import { describe, expect, it } from "vitest";
import { captureBulkEditBaseline, type BulkEditDraft } from "./bulk-edit-baseline";
import { advanceBulkEditSession, bulkEditSessionDirty, startBulkEditSession } from "./bulk-edit-session";

const draft = (overrides: Partial<BulkEditDraft> = {}): BulkEditDraft => ({
  isActive: true,
  pair: { price: 300, compareAt: null },
  profileId: "shp_default",
  codDepositPolicy: "inherit",
  stock: { sku_1: 5 },
  weight: { sku_1: 100 },
  ...overrides,
});

describe("bulk-edit-session", () => {
  it("starts the session from the row the grid received", () => {
    const received = captureBulkEditBaseline(draft(), 7);
    const session = startBulkEditSession(received, { isActive: false });
    expect(session?.baseline.revision).toBe(7);
    expect(session?.baseline.draft.pair.price).toBe(300);
    expect(session?.draft.isActive).toBe(false);
    expect(session?.draft.pair.price).toBe(300);
  });

  it("keeps the received baseline when a refetch brings a newer row", () => {
    const received = captureBulkEditBaseline(draft(), 7);
    const session = startBulkEditSession(received, { isActive: false })!;
    // A refetch landed: the grid now shows a row another admin changed.
    const refetched = captureBulkEditBaseline(
      draft({ codDepositPolicy: "required", pair: { price: 450, compareAt: null } }),
      9,
    );
    const next = startBulkEditSession(refetched, { isActive: true }, session)!;
    expect(next.baseline.revision).toBe(7);
    expect(next.baseline.draft.pair.price).toBe(300);
    expect(next.draft.pair.price).toBe(300);
    expect(next.draft.isActive).toBe(true);
  });

  it("ignores an edit for a row the grid no longer holds", () => {
    expect(startBulkEditSession(undefined, { isActive: false })).toBeNull();
  });

  it("moves the baseline forward after an accepted write and keeps the merchant's draft", () => {
    const session = startBulkEditSession(captureBulkEditBaseline(draft(), 7), { codDepositPolicy: "required" })!;
    const advanced = advanceBulkEditSession(session, draft({ codDepositPolicy: "required" }), 8);
    expect(advanced.baseline.revision).toBe(8);
    expect(advanced.baseline.draft.codDepositPolicy).toBe("required");
    expect(advanced.draft.codDepositPolicy).toBe("required");
  });

  it("is not dirty when the merchant changed nothing", () => {
    const session = startBulkEditSession(captureBulkEditBaseline(draft(), 7), { isActive: true })!;
    expect(bulkEditSessionDirty(session, ["sku_1"])).toBe(false);
  });

  it("is dirty when the merchant changed a cell", () => {
    const session = startBulkEditSession(captureBulkEditBaseline(draft(), 7), { codDepositPolicy: "exempt" })!;
    expect(bulkEditSessionDirty(session, ["sku_1"])).toBe(true);
  });
});
