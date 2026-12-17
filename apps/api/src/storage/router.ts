import { ServiceUnavailableError } from "@scalius/core/errors";
import {
  resolveBucketForKey,
  type R2Bucket as CoreR2Bucket,
} from "@scalius/core/integrations/storage-routing";

type StorageEnv = {
  MEDIA_BUCKET?: Env["MEDIA_BUCKET"];
  PRIVATE_BUCKET?: Env["PRIVATE_BUCKET"];
};

/**
 * Resolves the correct R2 bucket for a validated storage key.
 * Prefix selection is authoritative; callers never supply a bucket choice.
 */
export function bucketForStorageKey(env: StorageEnv, key: string): R2Bucket {
  return resolveBucketForKey(key, {
    MEDIA_BUCKET: env.MEDIA_BUCKET as unknown as CoreR2Bucket,
    PRIVATE_BUCKET: env.PRIVATE_BUCKET as unknown as CoreR2Bucket,
  }) as unknown as R2Bucket;
}

/** Returns the bound public media bucket or fails closed with a 503. */
export function mediaBucket(env: { MEDIA_BUCKET?: Env["MEDIA_BUCKET"] }): R2Bucket {
  if (!env?.MEDIA_BUCKET) {
    throw new ServiceUnavailableError("Public media storage is temporarily unavailable.");
  }
  return env.MEDIA_BUCKET;
}

/** Returns the bound private storage bucket or fails closed with a 503. */
export function privateBucket(env: { PRIVATE_BUCKET?: Env["PRIVATE_BUCKET"] }): R2Bucket {
  if (!env?.PRIVATE_BUCKET) {
    throw new ServiceUnavailableError("Private storage is temporarily unavailable.");
  }
  return env.PRIVATE_BUCKET;
}

/**
 * Backwards-compatible alias for the API-level storage router.
 */
export function getBucketForKey(key: string, env: Env): R2Bucket {
  return bucketForStorageKey(env, key);
}

export {
  STORAGE_PUBLIC_PREFIX,
  STORAGE_PRIVATE_PREFIX,
  STORAGE_PREFIXES,
  StorageKeyError,
  normalizeStorageObjectKey,
  storageClassForKey,
  assertPublicMediaKey,
  assertPrivateStorageKey,
  resolveBucketForKey,
  validateStorageKey,
  buildPrivateKey,
  buildMediaKey,
  isPublicMediaKey,
  isPrivateKey,
} from "@scalius/core/integrations/storage-routing";
