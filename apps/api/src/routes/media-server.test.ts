import { describe, expect, it, vi } from "vitest";
import { serveMediaRoute } from "./media-server";

const REVALIDATING = "public, max-age=0, must-revalidate";

function objectBody(text: string, overrides: Record<string, unknown> = {}) {
  const bytes = new TextEncoder().encode(text);
  const object: Record<string, unknown> = {
    key: "media/photo.jpg",
    size: bytes.byteLength,
    etag: '"abc"',
    httpEtag: '"abc"',
    httpMetadata: { contentType: "image/jpeg" },
    body: new Blob([bytes]).stream(),
    bodyUsed: false,
    arrayBuffer: async () => bytes.buffer,
    text: async () => text,
    json: async () => JSON.parse(text),
    blob: async () => new Blob([bytes]),
    writeHttpMetadata(headers: Headers) {
      const contentType = (this as { httpMetadata?: { contentType?: string } }).httpMetadata?.contentType;
      if (contentType) headers.set("Content-Type", contentType);
    },
    ...overrides,
  };
  return object;
}

function makeEnv(options: {
  media?: Record<string, unknown> | null;
  private?: Record<string, unknown>;
} = {}) {
  const mediaBucket =
    options.media === undefined
      ? {
          head: vi.fn(async () => objectBody("hello")),
          get: vi.fn(async () => objectBody("hello")),
          put: vi.fn(),
          delete: vi.fn(),
          list: vi.fn(async () => ({ objects: [], truncated: false, delimitedPrefixes: [] })),
        }
      : options.media;
  const privateBucket =
    options.private ?? {
      head: vi.fn(async () => objectBody("secret")),
      get: vi.fn(async () => objectBody("secret")),
      put: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(async () => ({ objects: [], truncated: false, delimitedPrefixes: [] })),
    };
  const env = {
    MEDIA_BUCKET: mediaBucket,
    PRIVATE_BUCKET: privateBucket,
  } as unknown as Env;
  return { env, mediaBucket: mediaBucket!, privateBucket: privateBucket! };
}

describe("public media route", () => {
  it("serves GET and HEAD with revalidating cache metadata and object headers", async () => {
    const { env, mediaBucket } = makeEnv();
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      { method: "GET" },
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    expect(response.headers.get("Content-Length")).toBe("5");
    expect(response.headers.get("ETag")).toBe('"abc"');
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Cache-Control")).toBe(REVALIDATING);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(mediaBucket.get).toHaveBeenCalledWith("media/photo.jpg", undefined);

    const head = await serveMediaRoute.request(
      "/media/photo.jpg",
      { method: "HEAD" },
      env,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("Content-Length")).toBe("5");
    expect(head.headers.get("Content-Type")).toBe("image/jpeg");
    expect(head.headers.get("Cache-Control")).toBe(REVALIDATING);
    expect(head.headers.get("ETag")).toBe('"abc"');
    expect(head.headers.get("Accept-Ranges")).toBe("bytes");
    expect(mediaBucket.head).toHaveBeenCalledWith("media/photo.jpg");
  });

  it("returns 304 for matching If-None-Match on GET and HEAD", async () => {
    const { env } = makeEnv();
    for (const method of ["GET", "HEAD"] as const) {
      for (const header of ['"abc"', 'W/"abc"', "*"]) {
        const response = await serveMediaRoute.request(
          "/media/photo.jpg",
          { method, headers: { "If-None-Match": header } },
          env,
        );
        expect(response.status, `${method} ${header}`).toBe(304);
        expect(await response.text()).toBe("");
        expect(response.headers.get("ETag")).toBe('"abc"');
        expect(response.headers.get("Cache-Control")).toBe(REVALIDATING);
      }
    }
  });

  it("supports byte ranges with 206, Content-Range, and Content-Length", async () => {
    const get = vi.fn(async () =>
      objectBody("ell", {
        size: 5,
        range: { offset: 1, length: 3 },
      }),
    );
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello")),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      { headers: { Range: "bytes=1-3" } },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", {
      range: expect.any(Headers),
    });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("ell");
    expect(response.headers.get("Content-Range")).toBe("bytes 1-3/5");
    expect(response.headers.get("Content-Length")).toBe("3");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Cache-Control")).toBe(REVALIDATING);
  });

  it("falls back to a full 200 when no valid range metadata is returned", async () => {
    const get = vi.fn(async () => objectBody("hello"));
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello")),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      { headers: { Range: "bytes=1-3" } },
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get("Content-Length")).toBe("5");
  });

  it("honors Range when If-Range matches the strong ETag", async () => {
    const get = vi.fn(async () =>
      objectBody("ell", {
        size: 5,
        range: { offset: 1, length: 3 },
      }),
    );
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello")),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": '"abc"',
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", {
      range: expect.any(Headers),
    });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("ell");
    expect(response.headers.get("Content-Range")).toBe("bytes 1-3/5");
  });

  it("ignores Range when If-Range has a weak ETag", async () => {
    const get = vi.fn(async () => objectBody("hello"));
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello")),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": 'W/"abc"',
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", undefined);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get("Content-Range")).toBeNull();
  });

  it("ignores Range when If-Range ETag mismatches", async () => {
    const get = vi.fn(async () => objectBody("hello"));
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello")),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": '"different"',
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", undefined);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get("Content-Range")).toBeNull();
  });

  it("honors Range when If-Range HTTP-date matches the object's upload time", async () => {
    const uploaded = new Date("2026-01-15T10:00:00Z");
    const get = vi.fn(async () =>
      objectBody("ell", {
        size: 5,
        range: { offset: 1, length: 3 },
        uploaded,
      }),
    );
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello", { uploaded })),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": "Thu, 15 Jan 2026 10:00:00 GMT",
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", {
      range: expect.any(Headers),
    });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("ell");
    expect(response.headers.get("Content-Range")).toBe("bytes 1-3/5");
  });

  it("ignores Range when If-Range HTTP-date mismatches", async () => {
    const get = vi.fn(async () => objectBody("hello"));
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello", { uploaded: new Date("2026-01-14T10:00:00Z") })),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": "Thu, 15 Jan 2026 10:00:00 GMT",
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", undefined);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get("Content-Range")).toBeNull();
  });

  it("honors Range when If-Range HTTP-date matches object uploaded with non-zero milliseconds", async () => {
    const uploaded = new Date("2026-01-15T10:00:00.123Z");
    const get = vi.fn(async () =>
      objectBody("ell", {
        size: 5,
        range: { offset: 1, length: 3 },
        uploaded,
      }),
    );
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello", { uploaded })),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": "Thu, 15 Jan 2026 10:00:00 GMT",
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", {
      range: expect.any(Headers),
    });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("ell");
    expect(response.headers.get("Content-Range")).toBe("bytes 1-3/5");
  });

  it("ignores Range when If-Range is an arbitrary non-HTTP-date string", async () => {
    const get = vi.fn(async () => objectBody("hello"));
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => objectBody("hello", { uploaded: new Date("2026-01-15T10:00:00Z") })),
        get,
      },
    });
    const response = await serveMediaRoute.request(
      "/media/photo.jpg",
      {
        headers: {
          Range: "bytes=1-3",
          "If-Range": "2026-01-15T10:00:00.000Z",
        },
      },
      env,
    );
    expect(get).toHaveBeenCalledWith("media/photo.jpg", undefined);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get("Content-Range")).toBeNull();
  });

  it("returns 404 for private, unknown, and malformed keys without reading private storage", async () => {
    const { env, mediaBucket, privateBucket } = makeEnv();
    const paths = [
      "/private/conversations/a/file.jpg",
      "/other/photo.jpg",
      "/media/%2e%2e/secret.jpg",
      "/media/photo.svg",
      `/media/${"a".repeat(400)}.jpg`,
    ];
    for (const path of paths) {
      const response = await serveMediaRoute.request(path, undefined, env);
      expect(response.status, path).toBe(404);
    }
    expect(mediaBucket.get).not.toHaveBeenCalled();
    expect(mediaBucket.head).not.toHaveBeenCalled();
    expect(privateBucket.get).not.toHaveBeenCalled();
    expect(privateBucket.head).not.toHaveBeenCalled();
    expect(privateBucket.list).not.toHaveBeenCalled();
  });

  it("returns 404 when the media object is missing", async () => {
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => null),
        get: vi.fn(async () => null),
      },
    });
    expect((await serveMediaRoute.request("/media/photo.jpg", undefined, env)).status).toBe(404);
    expect(
      (await serveMediaRoute.request("/media/photo.jpg", { method: "HEAD" }, env)).status,
    ).toBe(404);
  });

  it("returns 503 without fallback when MEDIA_BUCKET is missing", async () => {
    const { env, privateBucket } = makeEnv({ media: null });
    const response = await serveMediaRoute.request("/media/photo.jpg", undefined, env);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("Media storage is temporarily unavailable.");
    expect(privateBucket.get).not.toHaveBeenCalled();
    expect(privateBucket.head).not.toHaveBeenCalled();
  });

  it("returns 503 with no-store when storage throws", async () => {
    const { env } = makeEnv({
      media: {
        head: vi.fn(async () => {
          throw new Error("R2 down");
        }),
        get: vi.fn(async () => {
          throw new Error("R2 down");
        }),
      },
    });
    const response = await serveMediaRoute.request("/media/photo.jpg", undefined, env);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("rejects non-GET/HEAD public requests and defaults missing content type", async () => {
    const get = vi.fn(async () =>
      objectBody("hello", { httpMetadata: undefined }),
    );
    const { env } = makeEnv({
      media: { head: vi.fn(async () => null), get },
    });
    const post = await serveMediaRoute.request(
      "/media/photo.jpg",
      { method: "POST" },
      env,
    );
    expect(post.status).toBe(404);
    expect(get).not.toHaveBeenCalled();

    const response = await serveMediaRoute.request("/media/photo.jpg", undefined, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
  });
});
