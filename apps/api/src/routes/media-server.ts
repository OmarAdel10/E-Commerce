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

/**
 * Builds the 304 response headers for a HEAD probe (no body, just validators).
 */
function headResponseHeaders(head: R2Object): Headers {
  const etag = head.httpEtag ?? head.etag;
  const headers = new Headers();
  headers.set("etag", etag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", PUBLIC_MEDIA_CACHE_CONTROL);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Length", String(head.size));
  headers.set(
    "Content-Type",
    head.httpMetadata?.contentType ?? "application/octet-stream",
  );
  return headers;
}

/**
 * Evaluates the `If-Range` header per RFC 7233.
 * Returns true when a Range request should be honored (206). Returns false
 * when the validator mismatches or is weak, meaning Range must be ignored
 * and a full 200 returned.
 *
 * When no `If-Range` header is present, Range is honored by default.
 *
 * `If-Range` can carry either an ETag or an HTTP-date:
 * - No header → honor Range
 * - Strong ETag match → honor Range (byte-identical resource)
 * - Weak ETag → never honor Range (semantically equivalent but not byte-identical)
 * - ETag mismatch → ignore Range
 * - HTTP-date match → honor Range (resource unchanged since that date)
 * - HTTP-date mismatch → ignore Range
 */
function ifRangeMatches(ifRange: string | undefined, etag: string | undefined, uploaded: Date | undefined): boolean {
  // No If-Range header: honor Range by default
  if (!ifRange) return true;

  // Try as an ETag first
  const etagMatch = ifRange.match(/^(W\/)?"([^"]*)"$/);
  if (etagMatch) {
    // Weak validators cannot be used with If-Range per HTTP spec
    if (etagMatch[1]) return false;
    if (!etag) return false;
    // etag is quoted (e.g. `"abc"`), etagMatch[2] is unquoted (`abc`)
    return `"` + etagMatch[2] + `"` === etag;
  }

  // Try as an HTTP-date validator per RFC 7231
  const httpDate = new Date(ifRange);
  if (!isNaN(httpDate.getTime()) && uploaded) {
    // Validate that the input is actually an HTTP-date by round-tripping
    // through toUTCString() (RFC 1123 format). Arbitrary ISO dates or other
    // Date-parseable strings must not be accepted as HTTP-date validators.
    if (httpDate.toUTCString().toLowerCase() !== ifRange.trim().toLowerCase()) {
      return false;
    }
    // Compare at HTTP-date (whole-second) precision; R2 timestamps may contain
    // milliseconds while HTTP-date precision is one second.
    return Math.floor(httpDate.getTime() / 1000) === Math.floor(uploaded.getTime() / 1000);
  }

  return false;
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
  const ifRange = c.req.header("if-range");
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

    // When a Range header is present, check If-Range before deciding whether to
    // honor the range. Without If-Range, R2 honors Range natively. With If-Range,
    // we must validate the object's current state first: a strong ETag match or
    // matching HTTP-date means honor Range; anything else means ignore Range and
    // return a full 200.
    let rangeHonored = false;
    let object: RangedR2ObjectBody | R2Object | null;

    if (rangeRequested) {
      // Need object metadata (ETag, uploaded date) before deciding on Range.
      const head = await bucket.head(key);
      if (!head) return c.notFound();

      const headEtag = head.httpEtag ?? head.etag;

      // If-None-Match takes precedence over If-Range
      if (ifNoneMatchMatches(ifNoneMatch, headEtag)) {
        return new Response(null, {
          status: 304,
          headers: headResponseHeaders(head),
        });
      }

      rangeHonored = ifRangeMatches(ifRange, headEtag, head.uploaded);

      object = await bucket.get(
        key,
        rangeHonored ? { range: c.req.raw.headers } : undefined,
      );
    } else {
      object = await bucket.get(key, undefined);
    }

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
      rangeHonored &&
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
