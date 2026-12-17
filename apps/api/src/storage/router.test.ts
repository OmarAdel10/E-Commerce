import { describe, expect, it } from "vitest";
import { ServiceUnavailableError } from "@scalius/core/errors";
import {
  bucketForStorageKey,
  getBucketForKey,
  mediaBucket,
  privateBucket,
} from "./router";

const mediaBucketStub = { name: "media" } as never;
const privateBucketStub = { name: "private" } as never;

describe("API storage router", () => {
  it("routes each storage class to the matching binding", () => {
    const env = {
      MEDIA_BUCKET: mediaBucketStub,
      PRIVATE_BUCKET: privateBucketStub,
    } as unknown as Env;

    expect(bucketForStorageKey(env, "media/a.jpg")).toBe(mediaBucketStub);
    expect(getBucketForKey("private/conversations/a/file.jpg", env)).toBe(
      privateBucketStub,
    );
    expect(mediaBucket(env)).toBe(mediaBucketStub);
    expect(privateBucket(env)).toBe(privateBucketStub);
  });

  it("throws 503 on missing bindings without cross-bucket fallback", () => {
    const onlyPrivate = { PRIVATE_BUCKET: privateBucketStub } as unknown as Env;
    const onlyMedia = { MEDIA_BUCKET: mediaBucketStub } as unknown as Env;

    const calls = [
      () => bucketForStorageKey(onlyPrivate, "media/a.jpg"),
      () => bucketForStorageKey(onlyMedia, "private/a/file.jpg"),
      () => mediaBucket({} as Env),
      () => privateBucket({} as Env),
    ];

    for (const call of calls) {
      try {
        call();
        throw new Error("Expected ServiceUnavailableError");
      } catch (error) {
        expect(error).toBeInstanceOf(ServiceUnavailableError);
        expect((error as ServiceUnavailableError).status).toBe(503);
      }
    }
  });
});
