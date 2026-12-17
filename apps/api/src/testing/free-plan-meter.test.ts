import { describe, expect, it } from "vitest";
import { createFreePlanMeter } from "./free-plan-meter";

describe("free plan metering of both R2 buckets", () => {
  it("exposes MEDIA_BUCKET and PRIVATE_BUCKET and meters operations on both", async () => {
    const meter = createFreePlanMeter({ d1: {} as never });
    expect(meter.bindings.MEDIA_BUCKET).toBeDefined();
    expect(meter.bindings.PRIVATE_BUCKET).toBeDefined();
    expect(meter.bindings.MEDIA_BUCKET).not.toBe(meter.bindings.PRIVATE_BUCKET);

    const result = await meter.measure(async () => {
      await meter.bindings.MEDIA_BUCKET.put("media/a.jpg", "media-bytes");
      await meter.bindings.PRIVATE_BUCKET.put("private/a.bin", "private-bytes");
      const mediaObject = await meter.bindings.MEDIA_BUCKET.get("media/a.jpg");
      const privateObject = await meter.bindings.PRIVATE_BUCKET.get("private/a.bin");
      const mediaText = await new Response(mediaObject!.body).text();
      const privateText = await new Response(privateObject!.body).text();
      await meter.bindings.MEDIA_BUCKET.list({ prefix: "media/" });
      await meter.bindings.PRIVATE_BUCKET.head("private/a.bin");
      await meter.bindings.MEDIA_BUCKET.delete("media/a.jpg");
      await meter.bindings.PRIVATE_BUCKET.delete("private/a.bin");
      return { mediaText, privateText };
    });

    expect(result.value).toEqual({ mediaText: "media-bytes", privateText: "private-bytes" });
    expect(result.counters.r2Ops).toBe(8);

    const second = await meter.measure(async () => {
      await meter.bindings.PRIVATE_BUCKET.get("private/a.bin");
      return "ok";
    });
    expect(second.value).toBe("ok");
    expect(second.counters.r2Ops).toBe(1);
  });
});
