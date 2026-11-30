// apps/admin-v2/src/components/admin/product-list/bulk-edit-save.test.ts
// The bulk editor's save rules, on their own:
// - a write whose answer never arrived is reconciled against the row the
//   server holds, and the row continues only when the write landed;
// - a weight another admin changed since the baseline fails the row;
// - a field another admin changed while the write was in flight fails the
//   row, so the editor never carries a stale value under a newer revision;
// - what the server accepted stays acknowledged, so a retry sends only what
//   is still missing.

import { describe, expect, it, vi } from "vitest";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import type { BulkEditDraft } from "./bulk-edit-baseline";
import { saveBulkProductRow, type BulkSaveApi, type BulkSaveProduct, type BulkSaveProgress } from "./bulk-edit-save";

const messages = {
  rowFailed: "The row could not be saved.",
  weightChanged: "Another admin changed a weight.",
  rowChanged: "Another admin changed this product.",
};

const draft = (overrides: Partial<BulkEditDraft> = {}): BulkEditDraft => ({
  isActive: true,
  pair: { price: 300, compareAt: null },
  profileId: "shp_default",
  codDepositPolicy: "inherit",
  stock: { sku_1: 5 },
  weight: { sku_1: 100 },
  ...overrides,
});

const product = (overrides: Partial<BulkSaveProduct> = {}): BulkSaveProduct => ({
  id: "p_1",
  aggregateRevision: 4,
  hasOptions: false,
  isActive: true,
  price: 300,
  discountType: "percentage",
  discountAmount: 0,
  discountPercentage: 0,
  shippingProfileId: "shp_default",
  codDepositPolicy: "inherit",
  skus: [{ id: "sku_1", ships: true, trackInventory: true, onHand: 5, weightGrams: 100 }],
  ...overrides,
});

const options = { hasOptions: false, decimalPlaces: 2, salePrice: () => null };

// A flat discount: what customers pay is the base price minus the amount.
const discountedOptions = {
  ...options,
  salePrice: (price: number, discount: { discountAmount?: number | null }) => price - (discount.discountAmount ?? 0),
};

describe("saveBulkProductRow", () => {
  it("continues after a lost base-section response when the fresh row already holds the patch", async () => {
    // The base write never answered, but the server applied it: the editor
    // reads the row, sees the policy it tried to write, and carries on with
    // the revision the server moved to.
    const writeBase = vi.fn().mockRejectedValue(new TypeError("network"));
    const readRow = vi.fn().mockResolvedValue({
      row: product({ aggregateRevision: 5, codDepositPolicy: "required" }),
      error: null,
    });
    const writeWeight = vi.fn().mockResolvedValue(6);
    const progress: BulkSaveProgress[] = [];

    const result = await saveBulkProductRow(
      product(),
      draft({ codDepositPolicy: "required", weight: { sku_1: 150 } }),
      undefined,
      draft(),
      options,
      { readRow, writeBase, writeWeight, writeStock: vi.fn() },
      (step) => progress.push(step),
      messages,
    );

    expect(writeBase).toHaveBeenCalledTimes(1);
    expect(writeBase.mock.calls[0]?.[1]).toBe(4);
    // The weight goes out under the revision the server holds now, not the
    // one the write before it moved past.
    expect(writeWeight).toHaveBeenCalledWith("p_1", "sku_1", 5, 150);
    expect(progress.map((step) => step.acknowledged.codDepositPolicy)).toContain("required");
    expect(result.revision).toBe(6);
  });

  it("fails the row when a pending SKU weight changed after the base write", async () => {
    // The weight write landed, but another admin changed the weight still
    // pending: the row fails instead of overwriting their value.
    const row = product({
      skus: [
        { id: "sku_1", ships: true, trackInventory: true, onHand: 5, weightGrams: 100 },
        { id: "sku_2", ships: true, trackInventory: true, onHand: 5, weightGrams: 100 },
      ],
    });
    const writeBase = vi.fn().mockResolvedValue(5);
    const readRow = vi.fn()
      .mockResolvedValueOnce({ row, error: null })
      .mockResolvedValueOnce({
        row: product({
          aggregateRevision: 6,
          codDepositPolicy: "required",
          skus: [
            { id: "sku_1", ships: true, trackInventory: true, onHand: 5, weightGrams: 150 },
            { id: "sku_2", ships: true, trackInventory: true, onHand: 5, weightGrams: 250 },
          ],
        }),
        error: null,
      });
    const writeWeight = vi.fn().mockRejectedValue(new TypeError("network"));

    await expect(
      saveBulkProductRow(
        row,
        draft({ codDepositPolicy: "required", weight: { sku_1: 150, sku_2: 200 } }),
        undefined,
        draft({ weight: { sku_1: 100, sku_2: 100 } }),
        options,
        { readRow, writeBase, writeWeight, writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow(messages.weightChanged);

    // The weight that changed is never written.
    expect(writeWeight).toHaveBeenCalledTimes(1);
    expect(writeWeight.mock.calls[0]?.[1]).toBe("sku_1");
  });

  it("fails the row when another admin changed the price while the base write was in flight", async () => {
    // The base write landed, but another admin changed the price in between.
    // Carrying the newer revision forward would let the next write overwrite
    // their price without a conflict, so the row fails instead.
    const writeBase = vi.fn().mockRejectedValue(new TypeError("network"));
    const readRow = vi.fn().mockResolvedValue({
      row: product({ aggregateRevision: 5, codDepositPolicy: "required", price: 400 }),
      error: null,
    });
    const writeWeight = vi.fn();

    await expect(
      saveBulkProductRow(
        product(),
        draft({ codDepositPolicy: "required", weight: { sku_1: 150 } }),
        undefined,
        draft(),
        options,
        { readRow, writeBase, writeWeight, writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow(messages.rowChanged);

    // The row stops here: no weight goes out under a revision the editor
    // does not hold.
    expect(writeWeight).not.toHaveBeenCalled();
  });

  it("fails the row when another admin changed the price while the weight write was in flight", async () => {
    // The weight write landed, but another admin changed the price in
    // between: the revision the fresh row carries is newer than the baseline
    // the editor holds, so the row fails instead of carrying it forward.
    const writeBase = vi.fn().mockResolvedValue(5);
    const readRow = vi.fn()
      .mockResolvedValueOnce({ row: product(), error: null })
      .mockResolvedValueOnce({
        row: product({
          aggregateRevision: 6,
          codDepositPolicy: "required",
          price: 400,
          skus: [{ id: "sku_1", ships: true, trackInventory: true, onHand: 5, weightGrams: 150 }],
        }),
        error: null,
      });
    const writeWeight = vi.fn().mockRejectedValue(new TypeError("network"));

    await expect(
      saveBulkProductRow(
        product(),
        draft({ codDepositPolicy: "required", weight: { sku_1: 150 } }),
        undefined,
        draft(),
        options,
        { readRow, writeBase, writeWeight, writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow(messages.rowChanged);
  });

  it("fails the row when another admin changed the deposit policy while the base write was in flight", async () => {
    // The base write carried the price alone, so the fresh row holds the
    // price the editor wrote. Another admin changed the deposit policy in
    // between: carrying the newer revision forward would let the next write
    // overwrite their policy without a conflict, so the row fails instead.
    const writeBase = vi.fn().mockRejectedValue(new TypeError("network"));
    const readRow = vi.fn().mockResolvedValue({
      row: product({
        aggregateRevision: 5,
        price: 250,
        discountType: "flat",
        discountAmount: 0,
        discountPercentage: 0,
        codDepositPolicy: "required",
      }),
      error: null,
    });
    const writeWeight = vi.fn();

    await expect(
      saveBulkProductRow(
        product(),
        draft({ pair: { price: 250, compareAt: null }, weight: { sku_1: 150 } }),
        undefined,
        draft(),
        options,
        { readRow, writeBase, writeWeight, writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow(messages.rowChanged);

    // The row stops here: no weight goes out under a revision the editor
    // does not hold.
    expect(writeWeight).not.toHaveBeenCalled();
  });

  it("fails the row when another admin cleared the price while the base write was in flight", async () => {
    // Another admin cleared the price while the write was in flight. A price
    // of no price is a change like any other: the row fails instead of
    // carrying the newer revision forward over the cleared price.
    const writeBase = vi.fn().mockRejectedValue(new TypeError("network"));
    const readRow = vi.fn().mockResolvedValue({
      row: product({ aggregateRevision: 5, codDepositPolicy: "required", price: null }),
      error: null,
    });
    const writeWeight = vi.fn();

    await expect(
      saveBulkProductRow(
        product(),
        draft({ codDepositPolicy: "required", weight: { sku_1: 150 } }),
        undefined,
        draft(),
        options,
        { readRow, writeBase, writeWeight, writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow(messages.rowChanged);

    expect(writeWeight).not.toHaveBeenCalled();
  });

  it("fails the row when another admin cleared the price while the weight write was in flight", async () => {
    // The weight write landed, but another admin cleared the price in
    // between: the revision the fresh row carries is newer than the baseline
    // the editor holds, so the row fails instead of carrying it forward.
    const writeBase = vi.fn().mockResolvedValue(5);
    const readRow = vi.fn()
      .mockResolvedValueOnce({ row: product(), error: null })
      .mockResolvedValueOnce({
        row: product({
          aggregateRevision: 6,
          codDepositPolicy: "required",
          price: null,
          skus: [{ id: "sku_1", ships: true, trackInventory: true, onHand: 5, weightGrams: 150 }],
        }),
        error: null,
      });
    const writeWeight = vi.fn().mockRejectedValue(new TypeError("network"));

    await expect(
      saveBulkProductRow(
        product(),
        draft({ codDepositPolicy: "required", weight: { sku_1: 150 } }),
        undefined,
        draft(),
        options,
        { readRow, writeBase, writeWeight, writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow(messages.rowChanged);
  });

  it("keeps a discounted row another admin did not change", async () => {
    // The row carries a flat discount, so what customers pay is the base
    // price minus the amount. The row the server holds is the same row, so
    // the save carries on.
    const discounted = product({ discountType: "flat", discountAmount: 50, discountPercentage: 0 });
    const writeBase = vi.fn().mockRejectedValue(new TypeError("network"));
    const readRow = vi.fn().mockResolvedValue({
      row: product({ aggregateRevision: 5, codDepositPolicy: "required", discountType: "flat", discountAmount: 50, discountPercentage: 0 }),
      error: null,
    });
    const writeWeight = vi.fn().mockResolvedValue(6);

    const result = await saveBulkProductRow(
      discounted,
      draft({ pair: { price: 250, compareAt: 300 }, codDepositPolicy: "required", weight: { sku_1: 150 } }),
      undefined,
      draft({ pair: { price: 250, compareAt: 300 } }),
      discountedOptions,
      { readRow, writeBase, writeWeight, writeStock: vi.fn() },
      () => {},
      messages,
    );

    expect(writeWeight).toHaveBeenCalledWith("p_1", "sku_1", 5, 150);
    expect(result.revision).toBe(6);
  });

  it("keeps the acknowledged base patch when a later stock write fails", async () => {
    // The base patch was accepted, so it stays acknowledged; the stock write
    // failed, so the stock never became acknowledged and a retry sends the
    // stock alone.
    const writeBase = vi.fn().mockResolvedValue(5);
    const writeStock = vi.fn().mockRejectedValue(new AdminApiResponseError("refused", 422));
    const progress: BulkSaveProgress[] = [];

    await expect(
      saveBulkProductRow(
        product(),
        draft({ codDepositPolicy: "required", stock: { sku_1: 7 } }),
        undefined,
        draft(),
        options,
        { readRow: vi.fn(), writeBase, writeWeight: vi.fn(), writeStock },
        (step) => progress.push(step),
        messages,
      ),
    ).rejects.toThrow("refused");

    const last = progress[progress.length - 1];
    expect(last?.acknowledged.codDepositPolicy).toBe("required");
    expect(last?.acknowledged.stock.sku_1).toBe(5);
    expect(last?.revision).toBe(5);
  });

  it("keeps an earlier progress report unchanged when the row moves on", async () => {
    // Every report the save makes is a snapshot of what the server held at
    // that moment: a report the editor kept must not change when a later
    // write moves the row on.
    const writeBase = vi.fn().mockResolvedValue(5);
    const writeWeight = vi.fn().mockResolvedValue(6);
    const writeStock = vi.fn().mockResolvedValue(undefined);
    const readRow = vi.fn().mockResolvedValue({ row: product(), error: null });
    const progress: BulkSaveProgress[] = [];

    const result = await saveBulkProductRow(
      product(),
      draft({
        pair: { price: 350, compareAt: null },
        codDepositPolicy: "required",
        stock: { sku_1: 7 },
        weight: { sku_1: 150 },
      }),
      undefined,
      draft(),
      options,
      { readRow, writeBase, writeWeight, writeStock },
      (step) => progress.push(step),
      messages,
    );

    expect(progress).toHaveLength(3);
    // The base write carries the fields the merchant changed alone: the
    // price with its discount fields and the deposit policy, never the
    // fields the draft left alone.
    expect(writeBase.mock.calls[0]?.[2]).toEqual({
      price: 350,
      discountType: "flat",
      discountAmount: 0,
      discountPercentage: 0,
      codDepositPolicy: "required",
    });
    // The first report keeps the values the server held before the later
    // writes moved the row on.
    expect(progress[0]?.acknowledged.pair.price).toBe(350);
    expect(progress[0]?.acknowledged.weight.sku_1).toBe(100);
    expect(progress[0]?.acknowledged.stock.sku_1).toBe(5);
    expect(progress[1]?.acknowledged.weight.sku_1).toBe(150);
    expect(progress[1]?.acknowledged.stock.sku_1).toBe(5);
    expect(progress[2]?.acknowledged.stock.sku_1).toBe(7);
    // The row the editor keeps carries the last write.
    expect(result.acknowledged.weight.sku_1).toBe(150);
    expect(result.acknowledged.stock.sku_1).toBe(7);
  });

  it("keeps a refusal the server sent authoritative", async () => {
    // A conflict is an answer: the editor never reads the row again to
    // reconcile it, because the fresh row could carry another admin's write.
    const readRow = vi.fn();
    const writeBase = vi.fn().mockRejectedValue(new AdminApiResponseError("conflict", 409));

    await expect(
      saveBulkProductRow(
        product(),
        draft({ codDepositPolicy: "required" }),
        undefined,
        draft(),
        options,
        { readRow, writeBase, writeWeight: vi.fn(), writeStock: vi.fn() },
        () => {},
        messages,
      ),
    ).rejects.toThrow("conflict");

    expect(readRow).not.toHaveBeenCalled();
  });
});
