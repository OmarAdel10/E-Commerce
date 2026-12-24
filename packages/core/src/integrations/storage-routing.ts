import { ValidationError, ServiceUnavailableError } from "@scalius/core/errors";
import {
  MEDIA_POLICY,
  type SupportedMediaMimeType,
} from "@scalius/shared/media-policy";
import { MEDIA_VARIANT_MAX_WIDTH } from "@scalius/shared/media-variants";

/**
 * Minimal R2Bucket interface matching the local env.d.ts definition.
 * Avoids importing @cloudflare/workers-types to prevent type conflicts
 * with the local env.d.ts definitions in apps/api/src/env.d.ts.
 */
export interface R2Bucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string, options?: Record<string, unknown>): Promise<R2ObjectBody | R2Object | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: Record<string, unknown>,
  ): Promise<R2Object>;
  delete(key: string | string[]): Promise<void>;
  list(options?: Record<string, unknown>): Promise<{
    objects: R2Object[];
    truncated: boolean;
    cursor?: string;
    delimitedPrefixes: string[];
  }>;
}

interface R2Object {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  uploadedAt?: Date;
  httpMetadata?: Record<string, string>;
  customMetadata?: Record<string, string>;
  writeHttpMetadata(headers: Headers): void;
}

interface R2ObjectBody extends R2Object {
  readonly body: ReadableStream;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  blob(): Promise<Blob>;
}

export const STORAGE_PUBLIC_PREFIX = "media/" as const;
export const STORAGE_PRIVATE_PREFIX = "private/" as const;

/**
 * Backwards-compatible prefix map. New code should prefer the named prefix
 * constants above.
 */
export const STORAGE_PREFIXES = {
  PUBLIC: STORAGE_PUBLIC_PREFIX,
  PRIVATE: STORAGE_PRIVATE_PREFIX,
} as const;

export type StorageClass = "public" | "private";

export type StorageKeyErrorCode = "invalid_key" | "unknown_prefix" | "too_long";

/** A validation failure for an R2 storage object key. */
export class StorageKeyError extends ValidationError {
  constructor(public readonly keyCode: StorageKeyErrorCode, message: string) {
    super(message);
    this.name = "StorageKeyError";
    // Preserve typed error codes for callers while keeping AppError's
    // 400 status mapping from ValidationError.
    (this as { code: string }).code = keyCode;
  }
}

const MAX_STORAGE_KEY_LENGTH = 512;
const MAX_PUBLIC_MEDIA_BASE_KEY_LENGTH = 320;
// eslint-disable-next-line no-control-regex -- intentional control-char rejection in storage key validation
const INVALID_KEY_CHARACTERS = /[\s\\%?#\u0000-\u001f\u007f]/;
const PUBLIC_MEDIA_BASE_PATTERN = /^media\/[A-Za-z0-9][A-Za-z0-9/_-]*\.[A-Za-z0-9]{1,10}$/;
const MEDIA_VARIANT_PATTERN = /^(.+)\/([1-9]\d{0,3})\.webp$/;

function invalidKey(message: string): StorageKeyError {
  return new StorageKeyError("invalid_key", message);
}

/**
 * Validates and returns a canonical storage object key. This intentionally
 * does not trim, strip, or normalize invalid input into a valid key.
 */
export function normalizeStorageObjectKey(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw invalidKey("Storage key must be a non-empty string.");
  }
  if (raw.length > MAX_STORAGE_KEY_LENGTH) {
    throw new StorageKeyError(
      "too_long",
      `Storage key must be at most ${MAX_STORAGE_KEY_LENGTH} characters.`,
    );
  }
  if (INVALID_KEY_CHARACTERS.test(raw)) {
    throw invalidKey("Storage key contains invalid characters or encoded separators.");
  }
  if (raw.startsWith("/") || raw.endsWith("/") || raw.endsWith("\\")) {
    throw invalidKey("Storage key must not start or end with a separator.");
  }
  const segments = raw.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw invalidKey("Storage key contains empty or dot path segments.");
  }
  return raw;
}

export function storageClassForKey(key: string): StorageClass {
  const normalized = normalizeStorageObjectKey(key);
  if (normalized.startsWith(STORAGE_PUBLIC_PREFIX)) return "public";
  if (normalized.startsWith(STORAGE_PRIVATE_PREFIX)) return "private";
  throw new StorageKeyError(
    "unknown_prefix",
    `Storage key must start with "${STORAGE_PUBLIC_PREFIX}" or "${STORAGE_PRIVATE_PREFIX}".`,
  );
}

function assertSupportedMediaExtension(extension: string, expectedMimeType?: SupportedMediaMimeType): void {
  if (!/^[a-z0-9]{1,10}$/.test(extension)) {
    throw invalidKey("Public media key has an invalid file extension.");
  }
  const mimeTypes = Object.entries(MEDIA_POLICY) as Array<
    [SupportedMediaMimeType, (typeof MEDIA_POLICY)[SupportedMediaMimeType]]
  >;
  if (expectedMimeType) {
    const policy = MEDIA_POLICY[expectedMimeType];
    if (!policy || !(policy.extensions as readonly string[]).includes(extension)) {
      throw invalidKey("Public media key extension does not match its MIME type.");
    }
    return;
  }
  if (!mimeTypes.some(([, policy]) => (policy.extensions as readonly string[]).includes(extension))) {
    throw invalidKey("Public media key has an unsupported file extension.");
  }
}

/**
 * Validates a public media object key, including its extension/MIME policy and
 * optional generated variant (`/<width>.webp`) suffix.
 */
export function assertPublicMediaKey(
  key: string,
  expectedMimeType?: SupportedMediaMimeType,
): string {
  const normalized = normalizeStorageObjectKey(key);
  if (!normalized.startsWith(STORAGE_PUBLIC_PREFIX)) {
    throw invalidKey(`Public media key must start with "${STORAGE_PUBLIC_PREFIX}".`);
  }

  const variant = MEDIA_VARIANT_PATTERN.exec(normalized);
  if (variant) {
    if (expectedMimeType && expectedMimeType !== "image/webp") {
      throw invalidKey("Media variants are only available as webp images.");
    }
    const width = Number(variant[2]);
    if (!Number.isSafeInteger(width) || width <= 0 || width > MEDIA_VARIANT_MAX_WIDTH) {
      throw invalidKey("Media variant width is out of range.");
    }
    assertPublicMediaKey(variant[1]!);
    return normalized;
  }

  if (normalized.length > MAX_PUBLIC_MEDIA_BASE_KEY_LENGTH) {
    throw new StorageKeyError(
      "too_long",
      `Public media key must be at most ${MAX_PUBLIC_MEDIA_BASE_KEY_LENGTH} characters.`,
    );
  }
  if (!PUBLIC_MEDIA_BASE_PATTERN.test(normalized)) {
    throw invalidKey("Public media key has an invalid format.");
  }
  const extension = normalized.slice(normalized.lastIndexOf(".") + 1).toLowerCase();
  assertSupportedMediaExtension(extension, expectedMimeType);
  return normalized;
}

/** Validates a private storage key. */
export function assertPrivateStorageKey(key: string): string {
  const normalized = normalizeStorageObjectKey(key);
  if (!normalized.startsWith(STORAGE_PRIVATE_PREFIX)) {
    throw invalidKey(`Private storage key must start with "${STORAGE_PRIVATE_PREFIX}".`);
  }
  return normalized;
}

/**
 * Resolves the correct R2 bucket for a given object key.
 *
 * @param key The object key (must start with `media/` or `private/`)
 * @param env Environment containing MEDIA_BUCKET and PRIVATE_BUCKET bindings
 * @returns The R2Bucket for the key's prefix
 * @throws StorageKeyError if the key has an unknown, malformed, or traversal prefix
 * @throws ServiceUnavailableError if the resolved bucket binding is missing
 */
export function resolveBucketForKey(
  key: string,
  env: { MEDIA_BUCKET?: R2Bucket; PRIVATE_BUCKET?: R2Bucket },
): R2Bucket {
  const storageClass = storageClassForKey(key);
  if (storageClass === "public") {
    if (!env?.MEDIA_BUCKET) {
      throw new ServiceUnavailableError("Public media storage is temporarily unavailable.");
    }
    return env.MEDIA_BUCKET;
  }
  if (!env?.PRIVATE_BUCKET) {
    throw new ServiceUnavailableError("Private storage is temporarily unavailable.");
  }
  return env.PRIVATE_BUCKET;
}

/**
 * Validates that a key is well-formed for its prefix and does not contain
 * traversal or malformed segments. Does not validate the bucket binding.
 */
export function validateStorageKey(key: string): void {
  storageClassForKey(key);
}

export function isPublicMediaKey(key: string): boolean {
  try {
    return storageClassForKey(key) === "public";
  } catch {
    return false;
  }
}

export function isPrivateKey(key: string): boolean {
  try {
    return storageClassForKey(key) === "private";
  } catch {
    return false;
  }
}

/**
 * Builds a private storage key with the required prefix.
 * Use for digital products, conversations, agent artifacts, and plugins.
 */
export function buildPrivateKey(
  category: "digital" | "conversations" | "agent-artifacts" | "plugins",
  ...segments: string[]
): string {
  const key = `${STORAGE_PRIVATE_PREFIX}${category}/${segments.join("/")}`;
  return assertPrivateStorageKey(key);
}

/**
 * Builds a public media key. Use for product images, category/brand assets, etc.
 */
export function buildMediaKey(assetId: string, extension: string): string {
  const normalizedExt = extension.startsWith(".") ? extension.slice(1) : extension;
  return assertPublicMediaKey(`${STORAGE_PUBLIC_PREFIX}${assetId}.${normalizedExt}`);
}
