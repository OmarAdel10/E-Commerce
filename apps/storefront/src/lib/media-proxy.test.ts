import { describe, expect, it, vi } from "vitest";
import { INTERNAL_SERVICE_ORIGIN } from "@scalius/shared/platform-config";
import {
  MEDIA_CACHE_MAX_BYTES,
  mediaCacheKey,
  mediaKeyOfPath,
  serveStorefrontMedia,
} from "./media-proxy";

const REVALIDATING = "public, max-age=0, must-revalidate";

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://maven.businees.workers.dev${path}`, init);
}

function makeBackend(
  handler?: (request: Request) => Response | Promise<Response>,
) {
  return {
    fetch: vi.fn(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      if (handler) return handler(req);
      return new Response("hello", {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "5",
          ETag: '"abc"',
          "Last-Modified": "Wed, 01 Jan 2026 00:00:00 GMT",
        },
      });
    }),
  };
}

function makeCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (request: Request) => store.get(request.url)?.clone()),
    put: vi.fn(async (request: Request | string, response: Response) => {
      const key = typeof request === "string" ? request : request.url;
      store.set(key, response.clone());
    }),
    delete: vi.fn(async (request: Request | string) => {
      const key = typeof request === "string" ? request : request.url;
      return store.delete(key);
    }),
  };
}

function context(
  backend: ReturnType<typeof makeBackend> | null,
  overrides: Partial<Parameters<typeof serveStorefrontMedia>[1]> = {},
) {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    context: {
      env: { BACKEND_API: (backend ?? undefined) as never },
      workerVersion: "v1",
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      cache: null,
      ...overrides,
    },
  };
}

describe("storefront media path parsing", () => {
  it("parses public media keys and variants only", () => {
    expect(mediaKeyOfPath("/media/photo.jpg")).toBe("media/photo.jpg");
    expect(mediaKeyOfPath("/media/photo.jpg/320.webp")).toBe(
      "media/photo.jpg/320.webp",
    );
    expect(mediaKeyOfPath("/media/folder/photo.png")).toBe(
      "media/folder/photo.png",
    );
    expect(mediaKeyOfPath("/not-media/photo.jpg")).toBeNull();
    expect(mediaKeyOfPath("/media/photo.svg")).toBeNull();
    expect(mediaKeyOfPath("/media/photo.jpg/9999.webp")).toBeNull();
    expect(mediaKeyOfPath("/media/../private/file.jpg")).toBeNull();
    expect(mediaKeyOfPath("/media//photo.jpg")).toBeNull();
    expect(mediaKeyOfPath(`/media/${"a".repeat(210)}.jpg`)).toBeNull();
  });
});

describe("storefront media proxy", () => {
  it("serves cached/backend media through the doubled media API path with revalidating headers", async () => {
    const backend = makeBackend();
    const { context: ctx, pending } = context(backend);
    const response = await serveStorefrontMedia(request("/media/photo.jpg"), ctx);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe("hello");
    expect(response!.headers.get("Cache-Control")).toBe(REVALIDATING);
    expect(response!.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response!.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response!.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response!.headers.get("Content-Type")).toBe("image/jpeg");
    expect(response!.headers.get("Content-Length")).toBe("5");
    expect(response!.headers.get("ETag")).toBe('"abc"');
    expect(response!.headers.get("Last-Modified")).toBe(
      "Wed, 01 Jan 2026 00:00:00 GMT",
    );

    expect(backend.fetch).toHaveBeenCalledTimes(1);
    const backendRequest = backend.fetch.mock.calls[0]![0] as Request;
    expect(backendRequest.url).toBe(
      `${INTERNAL_SERVICE_ORIGIN}/api/v1/media/media/photo.jpg`,
    );
    expect(await Promise.all(pending)).toHaveLength(0);
  });

  it("returns null outside /media and rejects non-GET/HEAD and malformed/private paths", async () => {
    const backend = makeBackend();
    const { context: ctx } = context(backend);
    expect(await serveStorefrontMedia(request("/products"), ctx)).toBeNull();
    expect(await serveStorefrontMedia(request("/media/photo.jpg", { method: "POST" }), ctx))
      .toMatchObject({ status: 405 });

    for (const path of [
      "/private/file.jpg",
      "/media/%2e%2e/private/file.jpg",
    ]) {
      // WHATWG URL resolves dot segments before the gateway sees the path.
      expect(await serveStorefrontMedia(request(path), ctx), path).toBeNull();
    }
    for (const path of [
      "/media/photo.svg",
      "/media/%252e%252e/private/file.jpg",
      "/media/private/secret",
      "/media/photo.jpg//x.jpg",
    ]) {
      const response = await serveStorefrontMedia(request(path), ctx);
      expect(response?.status, path).toBe(404);
      expect(response?.headers.get("Cache-Control"), path).toBe("no-store");
    }
    expect(backend.fetch).not.toHaveBeenCalled();
  });

  it("forwards Range and conditional headers and preserves 304 responses", async () => {
    const backend = makeBackend((req) => {
      expect(req.headers.get("Range")).toBe("bytes=1-3");
      expect(req.headers.get("If-None-Match")).toBe('"abc"');
      expect(req.headers.get("If-Modified-Since")).toBe("Wed, 01 Jan 2026 00:00:00 GMT");
      expect(req.headers.get("If-Range")).toBe('"abc"');
      return new Response("ell", {
        status: 206,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "3",
          "Content-Range": "bytes 1-3/5",
          ETag: '"abc"',
        },
      });
    });
    const { context: ctx } = context(backend);
    const rangeResponse = await serveStorefrontMedia(
      request("/media/photo.jpg", {
        headers: {
          Range: "bytes=1-3",
          "If-None-Match": '"abc"',
          "If-Modified-Since": "Wed, 01 Jan 2026 00:00:00 GMT",
          "If-Range": '"abc"',
        },
      }),
      ctx,
    );
    expect(rangeResponse?.status).toBe(206);
    expect(rangeResponse!.headers.get("Content-Range")).toBe("bytes 1-3/5");
    expect(await rangeResponse!.text()).toBe("ell");

    const notModifiedBackend = makeBackend(() =>
      new Response(null, { status: 304, headers: { ETag: '"abc"' } }),
    );
    const { context: notModifiedCtx } = context(notModifiedBackend);
    const response = await serveStorefrontMedia(
      request("/media/photo.jpg", { headers: { "If-None-Match": '"abc"' } }),
      notModifiedCtx,
    );
    expect(response?.status).toBe(304);
    expect(await response!.text()).toBe("");
    expect(response!.headers.get("ETag")).toBe('"abc"');
    expect(response!.headers.get("Cache-Control")).toBe(REVALIDATING);
  });

  it("caches only GET 200 responses with bounded positive size and serves HEAD without a body", async () => {
    const cache = makeCache();
    const backend = makeBackend();
    const { context: ctx, pending } = context(backend, {
      cache: cache as never,
    });

    const head = await serveStorefrontMedia(
      request("/media/photo.jpg", { method: "HEAD" }),
      ctx,
    );
    expect(head?.status).toBe(200);
    expect(await head!.text()).toBe("");
    expect(cache.put).not.toHaveBeenCalled();

    const response = await serveStorefrontMedia(request("/media/photo.jpg"), ctx);
    expect(response?.status).toBe(200);
    await Promise.all(pending);
    expect(backend.fetch).toHaveBeenCalledTimes(2);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(cache.store.has(mediaCacheKey("https://maven.businees.workers.dev", "v1", "media/photo.jpg"))).toBe(true);

    const hit = await serveStorefrontMedia(request("/media/photo.jpg"), ctx);
    expect(hit?.status).toBe(200);
    expect(await hit!.text()).toBe("hello");
    expect(backend.fetch).toHaveBeenCalledTimes(2);

    for (const length of ["0", String(MEDIA_CACHE_MAX_BYTES + 1), "not-a-number"]) {
      const largeCache = makeCache();
      const largeBackend = makeBackend(() =>
        new Response("x", {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Length": length },
        }),
      );
      const { context: largeCtx, pending: largePending } = context(
        largeBackend,
        { cache: largeCache as never },
      );
      await serveStorefrontMedia(request("/media/photo.jpg"), largeCtx);
      await Promise.all(largePending);
      expect(largeCache.put, length).not.toHaveBeenCalled();
    }
  });

  it("bypasses the cache for range requests and forwards to the API", async () => {
    const cache = makeCache();
    const key = mediaCacheKey("https://maven.businees.workers.dev", "v1", "media/photo.jpg");
    cache.store.set(
      key,
      new Response("cached", {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "6",
          ETag: '"cached"',
        },
      }),
    );
    const backend = makeBackend((req) => {
      expect(req.headers.get("Range")).toBe("bytes=1-2");
      return new Response("ell", {
        status: 206,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "3",
          "Content-Range": "bytes 1-2/5",
          ETag: '"api"',
        },
      });
    });
    const { context: ctx } = context(backend, { cache: cache as never });
    const response = await serveStorefrontMedia(
      request("/media/photo.jpg", { headers: { Range: "bytes=1-2" } }),
      ctx,
    );
    expect(response?.status).toBe(206);
    expect(await response!.text()).toBe("ell");
    expect(response!.headers.get("Content-Range")).toBe("bytes 1-2/5");
    expect(backend.fetch).toHaveBeenCalledTimes(1);
    // Cache must not have been consulted for the range request
    expect(cache.match).not.toHaveBeenCalled();
  });

  it("bypasses the cache for conditional requests with If-None-Match and preserves upstream 304", async () => {
    const cache = makeCache();
    const key = mediaCacheKey("https://maven.businees.workers.dev", "v1", "media/photo.jpg");
    cache.store.set(
      key,
      new Response("cached", {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "6",
          ETag: '"cached"',
        },
      }),
    );
    const backend = makeBackend(() =>
      new Response(null, { status: 304, headers: { ETag: '"api"' } }),
    );
    const { context: ctx } = context(backend, { cache: cache as never });
    const response = await serveStorefrontMedia(
      request("/media/photo.jpg", { headers: { "If-None-Match": '"cached"' } }),
      ctx,
    );
    expect(response?.status).toBe(304);
    expect(await response!.text()).toBe("");
    expect(response!.headers.get("ETag")).toBe('"api"');
    expect(response!.headers.get("Cache-Control")).toBe(REVALIDATING);
    expect(backend.fetch).toHaveBeenCalledTimes(1);
    // Cache must not have been consulted for the conditional request
    expect(cache.match).not.toHaveBeenCalled();
  });

  it("bypasses the cache for conditional requests with If-Modified-Since and returns upstream response", async () => {
    const cache = makeCache();
    const key = mediaCacheKey("https://maven.businees.workers.dev", "v1", "media/photo.jpg");
    cache.store.set(
      key,
      new Response("cached", {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "6",
          ETag: '"cached"',
        },
      }),
    );
    const backend = makeBackend((req) => {
      expect(req.headers.get("If-Modified-Since")).toBe("Wed, 01 Jan 2026 00:00:00 GMT");
      return new Response("updated", {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "7",
          ETag: '"api"',
          "Last-Modified": "Wed, 01 Jan 2026 00:00:00 GMT",
        },
      });
    });
    const { context: ctx } = context(backend, { cache: cache as never });
    const response = await serveStorefrontMedia(
      request("/media/photo.jpg", {
        headers: { "If-Modified-Since": "Wed, 01 Jan 2026 00:00:00 GMT" },
      }),
      ctx,
    );
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe("updated");
    expect(response!.headers.get("ETag")).toBe('"api"');
    expect(response!.headers.get("Cache-Control")).toBe(REVALIDATING);
    expect(backend.fetch).toHaveBeenCalledTimes(1);
    // Cache must not have been consulted for the conditional request
    expect(cache.match).not.toHaveBeenCalled();
  });

  it("serves cache hits with public headers for normal GET requests", async () => {
    const cache = makeCache();
    const key = mediaCacheKey("https://maven.businees.workers.dev", "v1", "media/photo.jpg");
    cache.store.set(
      key,
      new Response("cached", {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": "6",
          ETag: '"cached"',
        },
      }),
    );
    const backend = makeBackend();
    const { context: ctx } = context(backend, { cache: cache as never });
    const response = await serveStorefrontMedia(request("/media/photo.jpg"), ctx);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe("cached");
    expect(response!.headers.get("Cache-Control")).toBe(REVALIDATING);
    expect(backend.fetch).not.toHaveBeenCalled();
  });

  it("maps upstream 404 to not found and upstream errors/binding absence to no-store errors", async () => {
    const { context: missingBinding } = context(null);
    const missing = await serveStorefrontMedia(request("/media/photo.jpg"), missingBinding);
    expect(missing?.status).toBe(404);
    expect(missing!.headers.get("Cache-Control")).toBe("no-store");

    const notFoundBackend = makeBackend(() => new Response("missing", { status: 404 }));
    const { context: notFoundCtx } = context(notFoundBackend);
    const notFound = await serveStorefrontMedia(request("/media/photo.jpg"), notFoundCtx);
    expect(notFound?.status).toBe(404);
    expect(notFound!.headers.get("Cache-Control")).toBe("no-store");

    const errorBackend = makeBackend(() => new Response("boom", { status: 500 }));
    const { context: errorCtx } = context(errorBackend);
    const errorResponse = await serveStorefrontMedia(request("/media/photo.jpg"), errorCtx);
    expect(errorResponse?.status).toBe(502);
    expect(errorResponse!.headers.get("Cache-Control")).toBe("no-store");

    const throwingBackend = { fetch: vi.fn(async () => { throw new Error("network"); }) };
    const { context: throwingCtx } = context(throwingBackend as never);
    const networkError = await serveStorefrontMedia(request("/media/photo.jpg"), throwingCtx);
    expect(networkError?.status).toBe(502);
    expect(networkError!.headers.get("Cache-Control")).toBe("no-store");
  });
});
