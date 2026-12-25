import { trimTrailingCharacter } from "@scalius/shared/text-scan";
// src/lib/storage.ts
// Cloudflare R2 storage – replaces AWS S3 SDK
import { AsyncLocalStorage } from "node:async_hooks";
import { nanoid } from "nanoid";
import { ValidationError, ServiceUnavailableError } from "@scalius/core/errors";
import {
  MEDIA_MULTIPART_MAX_PARTS,
  MEDIA_MULTIPART_PART_SIZE_BYTES,
  MEDIA_SIGNATURE_READ_BYTES,
  getMediaPolicy,
  validateMediaFileMetadata,
  validateMediaSignature,
  type SupportedMediaMimeType,
} from "@scalius/shared/media-policy";
import {
  mediaVariantObjectKey,
  mediaVariantWidths,
} from "@scalius/shared/media-variants";
import {
  assertPublicMediaKey,
  normalizeStorageObjectKey,
  resolveBucketForKey,
  storageClassForKey,
  type R2Bucket as RoutingR2Bucket,
} from "./storage-routing";

// Configuration constants
const UPLOAD_TIMEOUT = 30_000; // 30 s
const CUSTOM_METADATA_MAX_ENTRIES = 16;
const CUSTOM_METADATA_MAX_KEY_LENGTH = 64;
const CUSTOM_METADATA_MAX_VALUE_LENGTH = 512;
const CUSTOM_METADATA_APP_BUDGET_BYTES = 4 * 1024;
const MULTIPART_UPLOAD_ID_MAX_LENGTH = 512;
const PUBLIC_MEDIA_CACHE_CONTROL = "public, max-age=0, must-revalidate";
const APPROVED_MEDIA_ENDPOINT_ORIGIN = "https://api.businees.workers.dev";
const MULTIPART_ETAG_MAX_LENGTH = 256;

// ---------------------------------------------------------------------------
// Public media URL presentation context. R2 bindings remain request-scoped.
// ---------------------------------------------------------------------------
const publicMediaUrlContext = new AsyncLocalStorage<string>();

/**
 * Run one request with its public media URL available to deep projections.
 * AsyncLocalStorage keeps concurrent Worker requests isolated without passing
 * presentation configuration through every domain-service signature.
 */
export function withPublicMediaUrl<T>(
  publicUrl: string,
  callback: () => T,
): T {
  return publicMediaUrlContext.run(
    trimTrailingCharacter(publicUrl.trim(), "/"),
    callback,
  );
}

export function getPublicMediaUrl(baseUrl: string, key: string): string {
  const normalizedBase = trimTrailingCharacter(baseUrl.trim(), "/");
  const validatedKey = assertPublicMediaKey(key);
  return normalizedBase ? `${normalizedBase}/${validatedKey}` : validatedKey;
}

export function getCurrentPublicMediaUrl(
  key: string,
  publicUrl?: string,
): string {
  return getPublicMediaUrl(
    publicUrl ?? publicMediaUrlContext.getStore() ?? "",
    key,
  );
}

/**
 * Public URL a media row is published as: its largest pre-generated WebP
 * rendition when one exists (consumers derive the smaller ones from it, see
 * @scalius/shared/media-variants), otherwise the original upload.
 */
export function getCurrentMediaUrl(
  objectKey: string,
  variantWidth: number | null | undefined,
): string {
  return getCurrentPublicMediaUrl(
    variantWidth ? mediaVariantObjectKey(objectKey, variantWidth) : objectKey,
  );
}

// ---------------------------------------------------------------------------
// File validation
// ---------------------------------------------------------------------------
function validateImageFile(file: File) {
  return validateMediaFileMetadata({
    filename: file.name,
    mimeType: file.type,
    size: file.size,
    expectedKind: "image",
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface UploadResult {
  key: string;
  url: string;
  size: number;
  filename: string;
  mimeType: string;
}

export interface UploadFileMetadata {
  customMetadata?: Record<string, string>;
  sha256?: ArrayBuffer | ArrayBufferView | string;
  objectKey?: string;
}

/**
 * R2 does not cancel an in-flight put when the caller's local deadline wins.
 * Callers must retain their deterministic object-key cleanup evidence when
 * this error is raised; a late successful put can still materialize.
 */
export class AmbiguousStorageWriteError extends ServiceUnavailableError {
  constructor() {
    super("Media storage timed out. The save was not confirmed.");
    this.name = "AmbiguousStorageWriteError";
  }
}

function boundedCustomMetadata(
  metadata: Record<string, string> | undefined,
): Record<string, string> {
  if (!metadata) return {};

  const output: Record<string, string> = {};
  let encodedBytes = 0;
  for (const [key, value] of Object.entries(metadata)) {
    if (Object.keys(output).length >= CUSTOM_METADATA_MAX_ENTRIES) break;
    if (
      !new RegExp(`^[a-zA-Z0-9_-]{1,${CUSTOM_METADATA_MAX_KEY_LENGTH}}$`).test(
        key,
      ) ||
      value.length > CUSTOM_METADATA_MAX_VALUE_LENGTH
    ) {
      continue;
    }
    const entryBytes = new TextEncoder().encode(`${key}:${value}`).byteLength;
    if (encodedBytes + entryBytes > CUSTOM_METADATA_APP_BUDGET_BYTES) break;
    output[key] = value;
    encodedBytes += entryBytes;
  }
  return output;
}

/** Validate a public media key (`media/…`) and its extension/MIME policy. */
export function validateMediaObjectKey(
  value: string,
  expectedMimeType?: SupportedMediaMimeType,
): string {
  return assertPublicMediaKey(value, expectedMimeType);
}

function validatedObjectKey(
  value: string | undefined,
  fallback: string,
  expectedMimeType: SupportedMediaMimeType,
): string {
  return validateMediaObjectKey(value ?? fallback, expectedMimeType);
}

export function buildMediaObjectKey(
  assetId: string,
  mimeType: SupportedMediaMimeType,
): string {
  const normalizedId = assetId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u.test(normalizedId)) {
    throw new ValidationError("Media asset ID is invalid.");
  }
  return validateMediaObjectKey(
    `media/${normalizedId}.${getMediaPolicy(mimeType).preferredExtension}`,
    mimeType,
  );
}

function validateMultipartUploadId(value: string): string {
  const uploadId = value.trim();
  if (
    uploadId.length === 0 ||
    uploadId.length > MULTIPART_UPLOAD_ID_MAX_LENGTH ||
    /[^\x21-\x7e]/u.test(uploadId)
  ) {
    throw new ValidationError("Media multipart upload ID is invalid.");
  }
  return uploadId;
}

function requireBucket(bucket?: R2Bucket): R2Bucket {
  if (!bucket) {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
  return bucket;
}

function objectMetadata(input: {
  filename: string;
  kind: "image" | "video";
  size: number;
  customMetadata?: Record<string, string>;
}): Record<string, string> {
  const customMetadata = boundedCustomMetadata(input.customMetadata);
  delete customMetadata.originalFilename;
  delete customMetadata.mediaKind;
  delete customMetadata.declaredSize;
  delete customMetadata.uploadedAt;
  return boundedCustomMetadata({
    originalFilename: input.filename,
    mediaKind: input.kind,
    declaredSize: String(input.size),
    uploadedAt: new Date().toISOString(),
    ...customMetadata,
  });
}

function byteViewsEqual(
  left: ArrayBuffer | ArrayBufferView,
  right: ArrayBuffer | ArrayBufferView,
): boolean {
  const leftBytes = ArrayBuffer.isView(left)
    ? new Uint8Array(left.buffer, left.byteOffset, left.byteLength)
    : new Uint8Array(left);
  const rightBytes = ArrayBuffer.isView(right)
    ? new Uint8Array(right.buffer, right.byteOffset, right.byteLength)
    : new Uint8Array(right);
  if (leftBytes.byteLength !== rightBytes.byteLength) return false;
  return leftBytes.every((byte, index) => byte === rightBytes[index]);
}

function reconciledUploadMatches(
  object: R2Object,
  expectedSize: number,
  expectedSha256: UploadFileMetadata["sha256"],
): boolean {
  if (object.size !== expectedSize) return false;
  if (!expectedSha256 || typeof expectedSha256 === "string") return true;
  const storedSha256 = r2ObjectSha256(object);
  return Boolean(
    storedSha256 && byteViewsEqual(storedSha256, expectedSha256),
  );
}

function r2ObjectSha256(object: R2Object): ArrayBuffer | undefined {
  if (!("checksums" in object)) return undefined;
  const checksums = object.checksums;
  if (
    typeof checksums !== "object" ||
    checksums === null ||
    !("sha256" in checksums)
  ) return undefined;
  return checksums.sha256 instanceof ArrayBuffer
    ? checksums.sha256
    : undefined;
}

/**
 * Upload a file to Cloudflare R2.
 *
 * @param file    The file to upload (from FormData)
 * @param bucket  Request-scoped R2 bucket binding
 * @param publicUrl  Public base URL override; falls back to request context
 */
export async function uploadFile(
  file: File,
  bucket?: R2Bucket,
  publicUrl?: string,
  metadata?: UploadFileMetadata,
): Promise<UploadResult> {
  const validation = validateImageFile(file);
  if (!validation.ok) {
    throw new ValidationError(validation.error);
  }
  const media = validation.value;

  const r2 = requireBucket(bucket);

  // If no request context or explicit URL exists, the result uses the bare key.
  const baseUrl = publicUrl ?? publicMediaUrlContext.getStore() ?? "";
  const key = validatedObjectKey(
    metadata?.objectKey,
    `media/${nanoid()}.${media.extension}`,
    media.mimeType,
  );

  let signatureBytes: ArrayBuffer;
  try {
    signatureBytes = await file.slice(0, MEDIA_SIGNATURE_READ_BYTES).arrayBuffer();
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
  const signature = validateMediaSignature(signatureBytes, media.mimeType);
  if (!signature.ok) throw new ValidationError(signature.error);

  let fileBuffer: ArrayBuffer;
  try {
    fileBuffer = await file.arrayBuffer();
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }

  // Upload with timeout
  const uploadPromise = r2.put(key, fileBuffer, {
    httpMetadata: {
      contentType: media.mimeType,
      cacheControl: PUBLIC_MEDIA_CACHE_CONTROL,
    },
    customMetadata: objectMetadata({
      filename: media.filename,
      kind: media.kind,
      size: media.size,
      customMetadata: metadata?.customMetadata,
    }),
    ...(metadata?.sha256 ? { sha256: metadata.sha256 } : {}),
  });

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`Upload timeout after ${UPLOAD_TIMEOUT} ms`)),
      UPLOAD_TIMEOUT,
    );
  });

  try {
    await Promise.race([uploadPromise, timeoutPromise]);
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("timeout")) {
      try {
        const reconciled = await r2.head(key);
        if (
          reconciled &&
          reconciledUploadMatches(reconciled, file.size, metadata?.sha256)
        ) {
          return {
            key,
            url: getPublicMediaUrl(baseUrl, key),
            size: file.size,
            filename: media.filename,
            mimeType: media.mimeType,
          };
        }
      } catch {
        // The deterministic key remains available to the caller for cleanup.
      }
      throw new AmbiguousStorageWriteError();
    }
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  return {
    key,
    url: getPublicMediaUrl(baseUrl, key),
    size: file.size,
    filename: media.filename,
    mimeType: media.mimeType,
  };
}

export interface CreateMediaMultipartUploadInput {
  objectKey: string;
  filename: string;
  mimeType: string;
  size: number;
  customMetadata?: Record<string, string>;
}

export interface MediaMultipartUploadHandle {
  key: string;
  uploadId: string;
  url: string;
}

export async function createMediaMultipartUpload(
  input: CreateMediaMultipartUploadInput,
  bucket?: R2Bucket,
  publicUrl?: string,
): Promise<MediaMultipartUploadHandle> {
  const validation = validateMediaFileMetadata(input);
  if (!validation.ok) throw new ValidationError(validation.error);
  const media = validation.value;
  const key = validateMediaObjectKey(input.objectKey, media.mimeType);
  const r2 = requireBucket(bucket);

  try {
    const upload = await r2.createMultipartUpload(key, {
      httpMetadata: {
        contentType: media.mimeType,
        cacheControl: PUBLIC_MEDIA_CACHE_CONTROL,
      },
      customMetadata: objectMetadata({
        filename: media.filename,
        kind: media.kind,
        size: media.size,
        customMetadata: input.customMetadata,
      }),
    });
    return {
      key: upload.key,
      uploadId: upload.uploadId,
      url: getCurrentPublicMediaUrl(upload.key, publicUrl),
    };
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

/**
 * R2 resume is a local handle constructor and does not prove that the upload
 * still exists. Callers must retain durable session state and handle operation
 * failures as terminal/expired upload outcomes.
 */
export function resumeMediaMultipartUpload(
  objectKey: string,
  uploadId: string,
  bucket?: R2Bucket,
): R2MultipartUpload {
  const key = validateMediaObjectKey(objectKey);
  const validatedUploadId = validateMultipartUploadId(uploadId);
  return requireBucket(bucket).resumeMultipartUpload(key, validatedUploadId);
}

export type MediaMultipartPartValue =
  | ReadableStream
  | ArrayBuffer
  | ArrayBufferView
  | Blob;

function knownBodyLength(value: MediaMultipartPartValue): number | null {
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof Blob) return value.size;
  return null;
}

export async function uploadMediaMultipartPart(input: {
  objectKey: string;
  uploadId: string;
  partNumber: number;
  size: number;
  isFinal: boolean;
  value: MediaMultipartPartValue;
  bucket?: R2Bucket;
}): Promise<R2UploadedPart> {
  if (
    !Number.isInteger(input.partNumber) ||
    input.partNumber < 1 ||
    input.partNumber > MEDIA_MULTIPART_MAX_PARTS
  ) {
    throw new ValidationError("Media multipart part number is invalid.");
  }
  if (
    !Number.isSafeInteger(input.size) ||
    input.size < 1 ||
    input.size > MEDIA_MULTIPART_PART_SIZE_BYTES ||
    (!input.isFinal && input.size !== MEDIA_MULTIPART_PART_SIZE_BYTES)
  ) {
    throw new ValidationError("Media multipart part size is invalid.");
  }
  const actualLength = knownBodyLength(input.value);
  if (actualLength !== null && actualLength !== input.size) {
    throw new ValidationError("Media multipart part length does not match.");
  }

  const upload = resumeMediaMultipartUpload(
    input.objectKey,
    input.uploadId,
    input.bucket,
  );
  try {
    return await upload.uploadPart(input.partNumber, input.value);
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

function validateCompletedParts(parts: R2UploadedPart[]): R2UploadedPart[] {
  if (parts.length < 1 || parts.length > MEDIA_MULTIPART_MAX_PARTS) {
    throw new ValidationError("Media multipart completion parts are invalid.");
  }
  const seen = new Set<number>();
  const validated = parts.map((part) => {
    if (
      !Number.isInteger(part.partNumber) ||
      part.partNumber < 1 ||
      part.partNumber > MEDIA_MULTIPART_MAX_PARTS ||
      seen.has(part.partNumber) ||
      part.etag.length < 1 ||
      part.etag.length > MULTIPART_ETAG_MAX_LENGTH ||
      [...part.etag].some((character) => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      })
    ) {
      throw new ValidationError("Media multipart completion parts are invalid.");
    }
    seen.add(part.partNumber);
    return { partNumber: part.partNumber, etag: part.etag };
  });
  const sorted = validated.sort((left, right) => left.partNumber - right.partNumber);
  if (sorted.some((part, index) => part.partNumber !== index + 1)) {
    throw new ValidationError("Media multipart completion parts are invalid.");
  }
  return sorted;
}

export async function completeMediaMultipartUpload(input: {
  objectKey: string;
  uploadId: string;
  parts: R2UploadedPart[];
  bucket?: R2Bucket;
}): Promise<R2Object> {
  const parts = validateCompletedParts(input.parts);
  const upload = resumeMediaMultipartUpload(
    input.objectKey,
    input.uploadId,
    input.bucket,
  );
  try {
    return await upload.complete(parts);
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

export async function abortMediaMultipartUpload(input: {
  objectKey: string;
  uploadId: string;
  bucket?: R2Bucket;
}): Promise<void> {
  const upload = resumeMediaMultipartUpload(
    input.objectKey,
    input.uploadId,
    input.bucket,
  );
  try {
    await upload.abort();
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

export async function headMediaObject(
  objectKey: string,
  bucket?: R2Bucket,
): Promise<R2Object | null> {
  const r2 = requireBucket(bucket);
  const key = validateMediaObjectKey(objectKey);
  try {
    return await r2.head(key);
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

/** Store one pre-generated WebP rendition beside its original object. */
export async function putMediaVariant(
  objectKey: string,
  width: number,
  body: ArrayBuffer | ArrayBufferView,
  bucket?: R2Bucket,
): Promise<void> {
  const key = validateMediaObjectKey(mediaVariantObjectKey(objectKey, width));
  const r2 = requireBucket(bucket);
  try {
    await r2.put(key, body, {
      httpMetadata: {
        contentType: "image/webp",
        cacheControl: PUBLIC_MEDIA_CACHE_CONTROL,
      },
    });
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

/** Delete the renditions recorded for an original object. */
export async function deleteMediaVariants(
  objectKey: string,
  variantWidth: number | null,
  bucket?: R2Bucket,
): Promise<void> {
  if (!variantWidth) return;
  const keys = mediaVariantWidths(variantWidth).map((width) =>
    validateMediaObjectKey(mediaVariantObjectKey(objectKey, width)),
  );
  const r2 = requireBucket(bucket);
  try {
    await r2.delete(keys);
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

export interface StorageBucketBindings {
  MEDIA_BUCKET?: R2Bucket;
  PRIVATE_BUCKET?: R2Bucket;
}

function isBucketBindings(
  value: R2Bucket | StorageBucketBindings,
): value is StorageBucketBindings {
  return "MEDIA_BUCKET" in value || "PRIVATE_BUCKET" in value;
}

/**
 * Delete an object from Cloudflare R2. The validated key prefix selects the
 * bucket; callers cannot route private keys into the public bucket (or vice
 * versa) by passing a single bucket binding.
 */
export async function deleteFile(
  key: string,
  target?: StorageBucketBindings | R2Bucket,
): Promise<void> {
  const normalizedKey = normalizeStorageObjectKey(key);
  const storageClass = storageClassForKey(normalizedKey);
  let resolvedBucket: R2Bucket;

  if (!target) {
    resolvedBucket = resolveBucketForKey(normalizedKey, {}) as unknown as R2Bucket;
  } else if (isBucketBindings(target)) {
    resolvedBucket = resolveBucketForKey(normalizedKey, {
      MEDIA_BUCKET: target.MEDIA_BUCKET as unknown as RoutingR2Bucket,
      PRIVATE_BUCKET: target.PRIVATE_BUCKET as unknown as RoutingR2Bucket,
    }) as unknown as R2Bucket;
  } else if (storageClass === "public") {
    // Legacy single-bucket callers may only delete public media. Private keys
    // always require explicit bucket routing so they can never hit MEDIA_BUCKET.
    resolvedBucket = target;
  } else {
    throw new ValidationError(
      "Private storage keys require bucket bindings for deleteFile().",
    );
  }

  try {
    await resolvedBucket.delete(normalizedKey);
  } catch {
    throw new ServiceUnavailableError("Media storage is temporarily unavailable.");
  }
}

/**
 * Extract the public media object key from a full URL on the approved Maven
 * API media endpoint. Returns null for private/unknown keys and malformed,
 * traversal, or encoded URLs.
 */
export function extractKeyFromUrl(url: string): string | null {
  if (typeof url !== "string" || !url || url !== url.trim()) return null;
  const raw = url;
  if (raw.includes("?") || raw.includes("#")) return null;
  // eslint-disable-next-line no-control-regex -- intentional control-char rejection for storage key validation
  if (/[\s\\%\u0000-\u001f\u007f]/.test(raw)) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== APPROVED_MEDIA_ENDPOINT_ORIGIN ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }

  const schemeEnd = raw.indexOf("://");
  const pathStart = raw.indexOf("/", schemeEnd + 3);
  const rawPath = pathStart >= 0 ? raw.slice(pathStart) : "";
  const routePrefix = "/api/v1/media/";
  if (!rawPath.startsWith(`${routePrefix}media/`)) return null;

  const rawKey = rawPath.slice(routePrefix.length);
  const rawSegments = rawPath.slice(1).split("/");
  if (rawSegments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  try {
    return assertPublicMediaKey(rawKey);
  } catch {
    return null;
  }
}
