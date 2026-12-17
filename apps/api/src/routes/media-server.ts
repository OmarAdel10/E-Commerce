import { OpenAPIHono } from "@hono/zod-openapi";
import { Context } from "hono";
import { validateMediaObjectKey } from "@scalius/core/integrations/storage";
import { isInternalServiceUrl } from "@scalius/shared/platform-config";
import { bucketForStorageKey } from "../storage/router";

const app = new OpenAPIHono<{ Bindings: Env }>();

type RangedR2ObjectBody = R2ObjectBody & {
  range?: {
    offset?: number;
    length?: number;
  };
};

const PUBLIC_MEDIA_CACHE_CONTROL = "public, max-age=0, must-revalidate";

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const target = normalize(etag);
  return header.split(",").some((candidate) => {
    const value = normalize(candidate);
    return value === "*" || value === target;
  });
}

const storageUnavailable = () =>
  new Response("Media storage is temporarily unavailable.", {
    status: 503,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });

/**
 * Public media route. Serves validated objects under the `media/` prefix from
 * MEDIA_BUCKET. Inside requests from the internal service origin are allowed
 * for non-GET/HEAD methods; public callers only get GET/HEAD.
 */
app.use("*", async (c, next) => {
  const isPublicMethod = c.req.method === "GET" || c.req.method === "HEAD";
  if (
    process.env.NODE_ENV !== "development" &&
    !isPublicMethod &&
    !isInternalServiceUrl(c.req.url)
  ) {
    return c.notFound();
  }
  await next();
});

async function handleMediaRequest(c: Context<{ Bindings: Env }>) {
  const rawKey = c.req.param("key");
  if (!rawKey) return c.notFound();
  let key: string;
  try {
    key = validateMediaObjectKey(rawKey);
  } catch {
    return c.notFound();
  }

  let bucket: R2Bucket;
  try {
    bucket = bucketForStorageKey(c.env, key);
  } catch {
    return storageUnavailable();
  }

  const ifNoneMatch = c.req.header("if-none-match");
  const isHead = c.req.method === "HEAD";

  try {
    if (isHead) {
      const object = await bucket.head(key);
      if (!object) return c.notFound();

      const etag = object.httpEtag ?? object.etag;
      const headers = new Headers();
      headers.set("etag", etag);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Cache-Control", PUBLIC_MEDIA_CACHE_CONTROL);
      headers.set("X-Content-Type-Options", "nosniff");
      if (ifNoneMatchMatches(ifNoneMatch, etag)) {
        return new Response(null, { status: 304, headers });
      }
      headers.set("Content-Length", String(object.size));
      headers.set(
        "Content-Type",
        object.httpMetadata?.contentType ?? "application/octet-stream",
      );
      return new Response(null, { status: 200, headers });
    }

    const rangeRequested = Boolean(c.req.header("range"));
    const object = (await bucket.get(
      key,
      rangeRequested ? { range: c.req.raw.headers } : undefined,
    )) as RangedR2ObjectBody | R2Object | null;
    if (!object || !("body" in object)) return c.notFound();

    const etag = object.httpEtag ?? object.etag;
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", etag);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", PUBLIC_MEDIA_CACHE_CONTROL);
    headers.set("X-Content-Type-Options", "nosniff");

    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }

    const offset = object.range?.offset;
    const length = object.range?.length;
    const ranged =
      rangeRequested &&
      Number.isSafeInteger(offset) &&
      Number.isSafeInteger(length) &&
      offset !== undefined &&
      length !== undefined &&
      offset >= 0 &&
      length > 0;
    if (ranged) {
      headers.set("Content-Length", String(length));
      headers.set(
        "Content-Range",
        `bytes ${offset}-${offset + length - 1}/${object.size}`,
      );
    } else {
      headers.set("Content-Length", String(object.size));
    }
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/octet-stream");
    }

    return new Response(object.body as BodyInit, {
      status: ranged ? 206 : 200,
      headers,
    });
  } catch {
    return storageUnavailable();
  }
}

app.on(["GET", "HEAD"], "/:key{.+}", handleMediaRequest);

export { app as serveMediaRoute };
