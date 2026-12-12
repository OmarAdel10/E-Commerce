import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteD1Database, type SqliteTestDatabase } from "@scalius/database/testing/sqlite-d1";
import { getCheckoutFlowValidationIssues } from "./flow";
import { getCheckoutFlowSettingsDocument, saveCheckoutFlowSettingsDocument } from "./flow-settings";

describe("manual COD settings remain independent of online advances", () => {
  let fixture: SqliteTestDatabase;
  beforeEach(() => { fixture = createSqliteD1Database(); });
  afterEach(() => fixture.sqlite.close());
  const base = () => ({ guestCheckoutEnabled: true, checkoutMode: "all" as const,
    partialPaymentEnabled: false, partialPaymentAmount: 0, expectedRevision: 0,
    availablePaymentMethods: ["cod"], codDepositEnabled: true, codDepositMode: "fixed" as const,
    codDepositAmount: 100, codDepositInstructions: "Transfer to store" });

  it("validates COD availability even when online advance is disabled", () => {
    expect(getCheckoutFlowValidationIssues({ ...base(), availablePaymentMethods: ["stripe"] })).toContain("Cash on delivery deposit requires Cash on Delivery to be enabled.");
  });

  it.each([0, -1])("refuses fixed deposit %i in the production settings writer", async (codDepositAmount) => {
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositAmount })).rejects.toThrow(/deposit amount/);
    expect((await getCheckoutFlowSettingsDocument(fixture.db)).revision).toBe(0);
  });

  it.each([0, 100, 1.5])("refuses percentage %i in the production settings writer", async (codDepositPercent) => {
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositMode: "percentage", codDepositPercent })).rejects.toThrow(/percentage/);
  });

  it("validates newly submitted inactive deposit settings before writing", async () => {
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositPercent: 1.5 }))
      .rejects.toThrow(/percentage/);
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, {
      ...base(), codDepositMode: "percentage", codDepositPercent: 25, codDepositAmount: -1,
    })).rejects.toThrow(/deposit amount/);
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, {
      ...base(), codDepositMode: "percentage", codDepositPercent: 25, codDepositAmount: 0.5,
    })).rejects.toThrow();
    expect((await getCheckoutFlowSettingsDocument(fixture.db)).revision).toBe(0);

    const saved = await saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositPercent: 0 });
    expect(saved.codDepositPercent).toBe(0);
  });

  it("refuses deposit instructions over the length limit", async () => {
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositInstructions: "x".repeat(2001) }))
      .rejects.toThrow(/instructions/);
    expect((await getCheckoutFlowSettingsDocument(fixture.db)).revision).toBe(0);

    const saved = await saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositInstructions: "x".repeat(2000) });
    expect(saved.codDepositInstructions).toHaveLength(2000);
  });

  it("refuses a default product policy the store does not offer", async () => {
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, { ...base(), codDepositDefaultProductPolicy: "sometimes" as never }))
      .rejects.toThrow(/default product policy/);
    expect((await getCheckoutFlowSettingsDocument(fixture.db)).revision).toBe(0);
  });

  it("preserves omitted deposit fields and refuses incompatible flow changes", async () => {
    const first = await saveCheckoutFlowSettingsDocument(fixture.db, base());
    const partial = { guestCheckoutEnabled: true, checkoutMode: "all" as const, partialPaymentEnabled: false,
      partialPaymentAmount: 0, expectedRevision: first.revision, availablePaymentMethods: ["cod"] };
    const second = await saveCheckoutFlowSettingsDocument(fixture.db, partial);
    expect(second.codDepositAmount).toBe(100);
    expect(second.codDepositInstructions).toBe("Transfer to store");
    await expect(saveCheckoutFlowSettingsDocument(fixture.db, { ...partial,
      expectedRevision: second.revision, checkoutMode: "gateways_only", availablePaymentMethods: ["stripe"],
    })).rejects.toThrow(/Cash on delivery deposit/);
    expect((await getCheckoutFlowSettingsDocument(fixture.db)).checkoutMode).toBe("all");
  });

  it("keeps the saved default product policy when a later save omits it", async () => {
    const first = await saveCheckoutFlowSettingsDocument(fixture.db, {
      ...base(), codDepositDefaultProductPolicy: "selected",
    });
    expect(first.codDepositDefaultProductPolicy).toBe("selected");
    const second = await saveCheckoutFlowSettingsDocument(fixture.db, {
      ...base(), expectedRevision: first.revision,
    });
    expect(second.codDepositDefaultProductPolicy).toBe("selected");
    expect((await getCheckoutFlowSettingsDocument(fixture.db)).codDepositDefaultProductPolicy).toBe("selected");
  });

  it("reads a checkout document saved before the default product policy as all", async () => {
    // A legacy row: written before the product-level policy existed.
    fixture.sqlite.prepare(`
      INSERT INTO settings (id, category, key, value, type, revision)
      VALUES ('legacy-checkout-document', 'checkout', 'document', ?, 'json', 1)
    `).run(JSON.stringify({
      guestCheckoutEnabled: true,
      checkoutMode: "all",
      partialPaymentEnabled: false,
      partialPaymentAmount: 0,
      autoFulfilMode: "after_payment",
      requireFullBillingAddress: false,
      codDepositEnabled: true,
      codDepositMode: "fixed",
      codDepositAmount: 100,
      codDepositPercent: 0,
      codDepositInstructions: "Transfer to store",
    }));
    const document = await getCheckoutFlowSettingsDocument(fixture.db);
    expect(document.codDepositDefaultProductPolicy).toBe("all");
    expect(document.codDepositEnabled).toBe(true);
  });
});
