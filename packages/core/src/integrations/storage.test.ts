import { describe, expect, it, vi } from "vitest";
import { ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import {
  createMediaMultipartUpload,
  deleteFile,
  extractKeyFromUrl,
  getCurrentPublicMediaUrl,
  getPublicMediaUrl,
  putMediaVariant,
  uploadFile,
  validateMediaObjectKey,
  withPublicMediaUrl,
} from "./storage";
import { StorageKeyError } from "./storage-routing";

const REVALIDATING = "public, max-age=0, must-revalidate";

function fakeBucket() {
  const puts: Array<{ key: string; options?: Record<string, unknown> }> = [];
  const deletes: Array<string | string[]> = [];
  const multipart: Array<{ key: string; options?: Record<string, unknown> }> = [];
  return {
    puts,
    deletes,
    multipart,
    put: vi.fn(async (key: string, _value: unknown, options?: Record<string, unknown>) => {
      puts.push({ key, options });
      return { key } as never;
    }),
    createMultipartUpload: vi.fn(async (key: string, options?: Record<string, unknown>) => {
      multipart.push({ key, options });
      return {
        key,
        uploadId: "upload-1",
        uploadPart: vi.fn(),
        complete: vi.fn(),
        abort: vi.fn(),
      } as never;
    }),
    delete: vi.fn(async (key: string | string[]) => {
      deletes.push(key);
    }),
    head: vi.fn(async () => null),
    get: vi.fn(async () => null),
    list: vi.fn(async () => ({ objects: [], truncated: false, delimitedPrefixes: [] })),
  };
}

describe("media key validation and public URL helpers", () => {
  it("validates only public media keys", () => {
    expect(validateMediaObjectKey("media/photo.jpg")).toBe("media/photo.jpg");
    expect(() => validateMediaObjectKey("private/conversations/a/file.jpg")).toThrow(
      ValidationError,
    );
    expect(() => validateMediaObjectKey("media/photo.svg")).toThrow(ValidationError);
  });

  it("builds URLs only for valid media keys and keeps the configured base path", () => {
    expect(
      getPublicMediaUrl(
        "https://api.businees.workers.dev/api/v1/media/",
        "media/photo.jpg",
      ),
    ).toBe("https://api.businees.workers.dev/api/v1/media/media/photo.jpg");
    expect(() =>
      getPublicMediaUrl(
        "https://api.businees.workers.dev/api/v1/media",
        "private/conversations/a/file.jpg",
      ),
    ).toThrow(ValidationError);
  });

  it("uses the request-local public media URL context", () => {
    withPublicMediaUrl("https://api.businees.workers.dev/api/v1/media", () => {
      expect(getCurrentPublicMediaUrl("media/photo.jpg")).toBe(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      );
    });
  });

  it("extracts keys only from the approved Maven API media endpoint", () => {
    expect(
      extractKeyFromUrl(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      ),
    ).toBe("media/photo.jpg");
    expect(
      extractKeyFromUrl(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg/320.webp",
      ),
    ).toBe("media/photo.jpg/320.webp");

    const rejected = [
      "https://api.example.com/api/v1/media/media/photo.jpg",
      "http://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      "https://api.businees.workers.dev/api/v1/media/photo.jpg",
      "https://api.businees.workers.dev/api/v1/media/private/file.jpg",
      "https://api.businees.workers.dev/api/v1/media/media/photo.jpg?x=1",
      "https://api.businees.workers.dev/api/v1/media/media/photo.jpg#hash",
      "https://api.businees.workers.dev/api/v1/media/media/../photo.jpg",
      "https://api.businees.workers.dev/api/v1/media/media/%2e%2e/photo.jpg",
      "https://api.businees.workers.dev/api/v1/media/media/photo.jpg/",
      " https://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      "https://api.businees.workers.dev/api/v1/media/media/photo.jpg ",
      "https://api.businees.workers.dev/api/v1/media/media/photo.jpg\n",
      "https://user:pass@api.businees.workers.dev/api/v1/media/media/photo.jpg",
      "not-a-url",
      "",
    ];
    for (const url of rejected) {
      expect(extractKeyFromUrl(url), url).toBeNull();
    }
  });
});

describe("media writes use revalidating cache headers", () => {
  it("uses revalidating metadata for single uploads", async () => {
    const bucket = fakeBucket();
    const file = new File(
      [new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
      "photo.jpg",
      { type: "image/jpeg" },
    );
    const result = await uploadFile(
      file,
      bucket as never,
      "https://api.businees.workers.dev/api/v1/media",
    );
    expect(result.url).toBe(
      `https://api.businees.workers.dev/api/v1/media/${result.key}`,
    );
    expect(bucket.puts).toHaveLength(1);
    expect(bucket.puts[0]!.options).toMatchObject({
      httpMetadata: {
        contentType: "image/jpeg",
        cacheControl: REVALIDATING,
      },
    });
  });

  it("uses revalidating metadata for multipart and variant uploads", async () => {
    const bucket = fakeBucket();
    const upload = await createMediaMultipartUpload(
      {
        objectKey: "media/0123456789abcdef.jpg",
        filename: "photo.jpg",
        mimeType: "image/jpeg",
        size: 1024,
      },
      bucket as never,
    );
    expect(upload.key).toBe("media/0123456789abcdef.jpg");
    expect(bucket.multipart[0]!.options).toMatchObject({
      httpMetadata: {
        contentType: "image/jpeg",
        cacheControl: REVALIDATING,
      },
    });

    await putMediaVariant(
      "media/0123456789abcdef.jpg",
      320,
      new Uint8Array([1, 2, 3]),
      bucket as never,
    );
    const variantPut = bucket.puts.find((entry) =>
      entry.key.endsWith("/320.webp"),
    );
    expect(variantPut).toBeDefined();
    expect(variantPut!.options).toMatchObject({
      httpMetadata: {
        contentType: "image/webp",
        cacheControl: REVALIDATING,
      },
    });
  });
});

describe("deleteFile bucket routing", () => {
  it("deletes public and private keys from their matching buckets", async () => {
    const media = fakeBucket();
    const privateStore = fakeBucket();
    const bindings = {
      MEDIA_BUCKET: media as never,
      PRIVATE_BUCKET: privateStore as never,
    };

    await deleteFile("media/photo.jpg", bindings);
    expect(media.deletes).toEqual(["media/photo.jpg"]);
    expect(privateStore.deletes).toEqual([]);

    await deleteFile("private/conversations/a/file.jpg", bindings);
    expect(media.deletes).toEqual(["media/photo.jpg"]);
    expect(privateStore.deletes).toEqual(["private/conversations/a/file.jpg"]);
  });

  it("keeps legacy single-bucket deletes public-only and refuses private keys", async () => {
    const bucket = fakeBucket();
    await deleteFile("media/photo.jpg", bucket as never);
    expect(bucket.deletes).toEqual(["media/photo.jpg"]);

    await expect(
      deleteFile("private/conversations/a/file.jpg", bucket as never),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(bucket.deletes).toEqual(["media/photo.jpg"]);
  });

  it("rejects invalid keys and missing bindings before touching storage", async () => {
    const media = fakeBucket();
    await expect(
      deleteFile("media/../secret.jpg", {
        MEDIA_BUCKET: media as never,
        PRIVATE_BUCKET: fakeBucket() as never,
      }),
    ).rejects.toBeInstanceOf(StorageKeyError);
    await expect(
      deleteFile("private/a/file.jpg", { MEDIA_BUCKET: media as never }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    await expect(deleteFile("media/photo.jpg")).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(media.deletes).toEqual([]);
  });
});
