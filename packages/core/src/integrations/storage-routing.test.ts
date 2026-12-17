import { describe, expect, it } from "vitest";
import { ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import { MEDIA_VARIANT_MAX_WIDTH } from "@scalius/shared/media-variants";
import {
  STORAGE_PREFIXES,
  StorageKeyError,
  assertPrivateStorageKey,
  assertPublicMediaKey,
  buildMediaKey,
  buildPrivateKey,
  isPrivateKey,
  isPublicMediaKey,
  normalizeStorageObjectKey,
  resolveBucketForKey,
  storageClassForKey,
  validateStorageKey,
} from "./storage-routing";

const mediaBucket = { label: "media" };
const privateBucket = { label: "private" };

function expectKeyError(fn: () => unknown, code: string): StorageKeyError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(StorageKeyError);
    expect(error).toBeInstanceOf(ValidationError);
    const keyError = error as StorageKeyError;
    expect(keyError.status).toBe(400);
    expect(keyError.code).toBe(code);
    expect(keyError.keyCode).toBe(code);
    return keyError;
  }
  throw new Error("Expected StorageKeyError");
}

describe("storage key validation and normalization", () => {
  it("exposes the two storage prefixes", () => {
    expect(STORAGE_PREFIXES).toEqual({ PUBLIC: "media/", PRIVATE: "private/" });
  });

  it("accepts valid media and private keys without mutation", () => {
    expect(normalizeStorageObjectKey("media/abc123.jpg")).toBe("media/abc123.jpg");
    expect(normalizeStorageObjectKey("private/conversations/abc/file.png")).toBe(
      "private/conversations/abc/file.png",
    );
  });

  it("keeps prefix classification separate from syntactic normalization", () => {
    expect(normalizeStorageObjectKey("just-a-file.jpg")).toBe("just-a-file.jpg");
    expectKeyError(() => storageClassForKey("just-a-file.jpg"), "unknown_prefix");
    expectKeyError(() => storageClassForKey("tmp/a.jpg"), "unknown_prefix");
    expectKeyError(() => validateStorageKey("tmp/a.jpg"), "unknown_prefix");
  });

  it.each([
    ["empty", "", "invalid_key"],
    ["non-string", null as unknown as string, "invalid_key"],
    ["whitespace", "media/a b.jpg", "invalid_key"],
    ["tab", "media/a\tb.jpg", "invalid_key"],
    ["newline", "media/a\nb.jpg", "invalid_key"],
    ["backslash", "media/a\\b.jpg", "invalid_key"],
    ["percent", "media/%2e%2e/a.jpg", "invalid_key"],
    ["query", "media/a.jpg?x=1", "invalid_key"],
    ["hash", "media/a.jpg#x", "invalid_key"],
    ["control", "media/a\u0000.jpg", "invalid_key"],
    ["leading slash", "/media/a.jpg", "invalid_key"],
    ["trailing slash", "media/a.jpg/", "invalid_key"],
    ["empty segment", "media//a.jpg", "invalid_key"],
    ["dot segment", "media/./a.jpg", "invalid_key"],
    ["dotdot segment", "media/../a.jpg", "invalid_key"],
    ["trailing ..", "private/a/..", "invalid_key"],
    ["prefix only media", "media/", "invalid_key"],
    ["prefix only private", "private/", "invalid_key"],
  ])("rejects %s", (_name, key, code) => {
    expectKeyError(() => normalizeStorageObjectKey(key), code);
  });

  it("rejects keys longer than 512 characters", () => {
    expectKeyError(
      () => normalizeStorageObjectKey(`media/${"a".repeat(506)}.jpg`),
      "too_long",
    );
  });

  it("does not trim surrounding whitespace", () => {
    expectKeyError(() => normalizeStorageObjectKey(" media/a.jpg "), "invalid_key");
  });

  it("classifies keys by prefix", () => {
    expect(storageClassForKey("media/a.jpg")).toBe("public");
    expect(storageClassForKey("private/conversations/a/file.jpg")).toBe("private");
    expectKeyError(() => storageClassForKey("other/a.jpg"), "unknown_prefix");
  });
});

describe("public media key policy", () => {
  it("accepts allowed base keys and expected MIME matches", () => {
    expect(assertPublicMediaKey("media/photo.jpg")).toBe("media/photo.jpg");
    expect(assertPublicMediaKey("media/folder/photo.png", "image/png")).toBe(
      "media/folder/photo.png",
    );
    expect(assertPublicMediaKey("media/video.mp4", "video/mp4")).toBe("media/video.mp4");
  });

  it("accepts valid webp variants and rejects invalid variants", () => {
    expect(assertPublicMediaKey("media/photo.jpg/320.webp")).toBe(
      "media/photo.jpg/320.webp",
    );
    expect(
      assertPublicMediaKey("media/photo.jpg/320.webp", "image/webp"),
    ).toBe("media/photo.jpg/320.webp");
    expectKeyError(
      () => assertPublicMediaKey("media/photo.jpg/0.webp"),
      "invalid_key",
    );
    expectKeyError(
      () =>
        assertPublicMediaKey(
          `media/photo.jpg/${MEDIA_VARIANT_MAX_WIDTH + 1}.webp`,
        ),
      "invalid_key",
    );
    expectKeyError(
      () => assertPublicMediaKey("media/photo.jpg/320.webp", "image/jpeg"),
      "invalid_key",
    );
  });

  it("rejects private keys, bad extensions, MIME mismatches, and overlong media keys", () => {
    expectKeyError(
      () => assertPublicMediaKey("private/conversations/a/file.jpg"),
      "invalid_key",
    );
    expectKeyError(() => assertPublicMediaKey("media/photo.svg"), "invalid_key");
    expectKeyError(
      () => assertPublicMediaKey("media/photo.png", "image/jpeg"),
      "invalid_key",
    );
    expectKeyError(
      () => assertPublicMediaKey(`media/${"a".repeat(316)}.jpg`),
      "too_long",
    );
    expectKeyError(() => assertPublicMediaKey("media/.jpg"), "invalid_key");
  });

  it("validates private keys", () => {
    expect(assertPrivateStorageKey("private/digital/a/file.pdf")).toBe(
      "private/digital/a/file.pdf",
    );
    expectKeyError(() => assertPrivateStorageKey("media/a.jpg"), "invalid_key");
  });
});

describe("bucket resolution", () => {
  const env = {
    MEDIA_BUCKET: mediaBucket,
    PRIVATE_BUCKET: privateBucket,
  } as never;

  it("routes media to MEDIA_BUCKET and private to PRIVATE_BUCKET", () => {
    expect(resolveBucketForKey("media/a.jpg", env)).toBe(mediaBucket);
    expect(resolveBucketForKey("private/conversations/a/file.jpg", env)).toBe(
      privateBucket,
    );
  });

  it("throws 503 when the required bucket is missing and never falls back", () => {
    const missingMedia = () => resolveBucketForKey("media/a.jpg", { PRIVATE_BUCKET: privateBucket } as never);
    const missingPrivate = () => resolveBucketForKey("private/a/file.jpg", { MEDIA_BUCKET: mediaBucket } as never);

    for (const call of [missingMedia, missingPrivate]) {
      try {
        call();
        throw new Error("Expected missing binding error");
      } catch (error) {
        expect(error).toBeInstanceOf(ServiceUnavailableError);
        expect((error as ServiceUnavailableError).status).toBe(503);
      }
    }
  });

  it("validates keys before resolving", () => {
    expectKeyError(() => resolveBucketForKey("other/a.jpg", env), "unknown_prefix");
  });

  it("exposes helper predicates and key builders", () => {
    expect(isPublicMediaKey("media/a.jpg")).toBe(true);
    expect(isPublicMediaKey("private/a/file.jpg")).toBe(false);
    expect(isPrivateKey("private/a/file.jpg")).toBe(true);
    expect(isPrivateKey("media/a.jpg")).toBe(false);
    expect(() => validateStorageKey("media/a.jpg")).not.toThrow();
    expect(buildPrivateKey("conversations", "a", "file.jpg")).toBe(
      "private/conversations/a/file.jpg",
    );
    expect(buildMediaKey("asset-12345678", "png")).toBe("media/asset-12345678.png");
  });
});
