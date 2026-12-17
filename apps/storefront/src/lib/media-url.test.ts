import { afterEach, describe, expect, it, vi } from "vitest";
import { requestRuntime } from "./api/runtime";
import {
  getCdnBase,
  getCdnCanonicalHostAliases,
  getSameOriginMediaSource,
  mediaImageUrl,
  resolveMediaUrl,
} from "./media-url";

function withRuntime<T>(
  runtime: Record<string, unknown>,
  callback: () => T,
): T {
  return requestRuntime.run(runtime as never, callback);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("storefront media URL resolution", () => {
  it("preserves the path-bearing Maven API media base for bare keys and variants", () => {
    const base = "https://api.businees.workers.dev/api/v1/media";
    withRuntime({ MEDIA_URL: base, SAME_ORIGIN_MEDIA: false }, () => {
      expect(getCdnBase()).toBe(base);
      expect(resolveMediaUrl("media/photo.jpg")).toBe(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      );
      expect(mediaImageUrl("media/photo.jpg", 320)).toBe(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      );
      expect(mediaImageUrl("media/photo.jpg/1600.webp", 400)).toBe(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg/426.webp",
      );
    });
  });

  it("keeps absolute URLs unchanged and rewrites them only for configured same-origin media", () => {
    const absolute =
      "https://api.businees.workers.dev/api/v1/media/media/photo.jpg";
    withRuntime(
      {
        MEDIA_URL: "https://api.businees.workers.dev/api/v1/media",
        STOREFRONT_URL: "https://maven.businees.workers.dev",
        SAME_ORIGIN_MEDIA: false,
      },
      () => {
        expect(resolveMediaUrl(absolute)).toBe(absolute);
        expect(getSameOriginMediaSource()).toBe("");
      },
    );

    withRuntime(
      {
        MEDIA_URL: "https://api.businees.workers.dev/api/v1/media",
        STOREFRONT_URL: "https://maven.businees.workers.dev",
        SAME_ORIGIN_MEDIA: true,
      },
      () => {
        expect(getSameOriginMediaSource()).toBe(
          "https://api.businees.workers.dev/api/v1/media",
        );
        expect(resolveMediaUrl(absolute)).toBe(
          "https://maven.businees.workers.dev/media/photo.jpg",
        );
        expect(resolveMediaUrl("media/photo.jpg")).toBe(
          "https://maven.businees.workers.dev/media/photo.jpg",
        );
      },
    );
  });

  it("does not rewrite media when a merchant canonical CDN owns the media source", () => {
    withRuntime(
      {
        MEDIA_URL: "https://api.businees.workers.dev/api/v1/media",
        STOREFRONT_URL: "https://maven.businees.workers.dev",
        SAME_ORIGIN_MEDIA: true,
        IMAGE_CDN_BASE_URL: "https://cdn.example.com",
      },
      () => {
        expect(getSameOriginMediaSource()).toBe("");
      },
    );
  });

  it("uses host-only aliases for canonical host matching while preserving a configured base", () => {
    withRuntime(
      {
        IMAGE_CDN_BASE_URL: "https://api.businees.workers.dev/api/v1/media",
        IMAGE_CDN_CANONICAL_HOST_ALIASES: [
          "https://old.example.com/media",
          "old2.example.com",
        ],
      },
      () => {
        expect(getCdnBase()).toBe(
          "https://api.businees.workers.dev/api/v1/media",
        );
        expect(getCdnCanonicalHostAliases()).toEqual([
          "old.example.com",
          "old2.example.com",
        ]);
      },
    );
  });

  it("reads client globals with full base path and host-only CDN fallback", () => {
    vi.stubGlobal("window", {
      __IMAGE_CDN_BASE_URL__: "https://api.businees.workers.dev/api/v1/media",
      __CDN_DOMAIN__: "api.businees.workers.dev",
    });
    withRuntime({}, () => {
      expect(getCdnBase()).toBe(
        "https://api.businees.workers.dev/api/v1/media",
      );
      expect(resolveMediaUrl("media/photo.jpg")).toBe(
        "https://api.businees.workers.dev/api/v1/media/media/photo.jpg",
      );
    });

    vi.stubGlobal("window", {
      __CDN_DOMAIN__: "api.businees.workers.dev",
    });
    withRuntime({}, () => {
      expect(getCdnBase()).toBe("https://api.businees.workers.dev");
    });
  });

  it("allows plain HTTP only for loopback media bases", () => {
    withRuntime({ MEDIA_URL: "http://localhost:8787/api/v1/media" }, () => {
      expect(getCdnBase()).toBe("http://localhost:8787/api/v1/media");
    });
    withRuntime({ MEDIA_URL: "http://api.businees.workers.dev/api/v1/media" }, () => {
      expect(getCdnBase()).toBe(
        "https://api.businees.workers.dev/api/v1/media",
      );
    });
  });
});
