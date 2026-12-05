// apps/admin-v2/src/components/admin/product-list/bulk-edit-save.ts
// The bulk editor's save: what one row's edits become on the server.
//
// The editor writes a row in three steps, each guarded by the revision the
// server holds:
// 1. the base section (status, price, profile, deposit policy);
// 2. the weight of every shipped SKU;
// 3. the on-hand quantity of every tracked SKU.
//
// A write whose answer never arrived may still have committed, so the editor
// reads the row again and continues only when the server already holds what
// it tried to write. A refusal the server did send is authoritative: the row
// fails. The rules live here, away from the grid, so they can be read and
// tested on their own.

import { pairFromStored } from "~/components/admin/product-form/compare-at";
import {
  acknowledgeBasePatch,
  bulkBasePatch,
  changedSkuWeights,
  isLostWriteResponse,
  productHasSkuWeight,
  productMatchesBasePatch,
  samePricePair,
  type BasePatch,
  type BulkEditBaseline,
  type BulkEditDraft,
  type BulkRowRead,
} from "./bulk-edit-baseline";

/** The SKU facts the save needs. */
export interface BulkSaveSku {
  id: string;
  /** The SKU ships, so it carries a weight. */
  ships: boolean;
  /** The SKU counts stock, so it carries an on-hand quantity. */
  trackInventory: boolean;
  onHand: number | null;
  weightGrams: number | null;
}

/** The product row the save needs. */
export interface BulkSaveProduct {
  id: string;
  aggregateRevision: number;
  hasOptions: boolean;
  isActive?: boolean;
  price?: number | null;
  discountType?: string | null;
  discountAmount?: number | null;
  discountPercentage?: number | null;
  shippingProfileId?: string | null;
  codDepositPolicy?: "inherit" | "required" | "exempt";
  skus: readonly BulkSaveSku[];
}

/** The price a row sells at after its discount, so a row's pair can be read. */
export type BulkSalePrice = (
  price: number,
  discount: { discountType?: string | null; discountPercentage?: number | null; discountAmount?: number | null },
) => number | null;

/** The writes the save makes: the editor's transport stays outside. */
export interface BulkSaveApi {
  /** The row as the server holds it right now. */
  readRow: (id: string) => Promise<BulkRowRead<BulkSaveProduct>>;
  /** The base-section write; returns the revision the server moved to. */
  writeBase: (id: string, revision: number, patch: BasePatch) => Promise<number>;
  /** The SKU weight write; returns the revision the server moved to. */
  writeWeight: (id: string, variantId: string, revision: number, grams: number | null) => Promise<number>;
  /** The stocktake write. */
  writeStock: (variantId: string, newStock: number) => Promise<void>;
}

/** What the server holds after every write the editor accepted. */
export interface BulkSaveProgress {
  /** The values the server holds for this row now. */
  acknowledged: BulkEditDraft;
  /** The revision the server holds them at. */
  revision: number;
}

/** The words the save reports with. */
export interface BulkSaveMessages {
  /** The row could not be read or written. */
  rowFailed: string;
  /** Another admin changed a weight the editor was about to write. */
  weightChanged: string;
  /** Another admin changed a field of the row the editor was writing. */
  rowChanged: string;
}

/**
 * True when the server holds a base field the patch did not carry that the
 * editor holds differently.
 *
 * A write whose answer never arrived makes the editor read the row again and
 * carry the revision it finds forward. That revision is newer than the
 * baseline the editor holds, so a field another admin changed in between
 * would be overwritten by the next write without a conflict. The row fails
 * instead, so the merchant decides what to do with the newer value.
 *
 * @param row The row the server holds now.
 * @param was The values the editor holds for the row.
 * @param patch The base fields this write carried: the editor's own.
 * @param salePrice The price a row sells at after its discount.
 */
export const baseFieldChangedByAnotherAdmin = (
  row: BulkSaveProduct,
  was: BulkEditDraft,
  patch: BasePatch,
  salePrice: BulkSalePrice,
): boolean => {
  if (!("isActive" in patch) && row.isActive !== undefined && row.isActive !== was.isActive) return true;
  if (!("shippingProfileId" in patch) && row.shippingProfileId !== undefined && (row.shippingProfileId ?? null) !== was.profileId) {
    return true;
  }
  if (!("codDepositPolicy" in patch) && row.codDepositPolicy !== undefined && row.codDepositPolicy !== was.codDepositPolicy) {
    return true;
  }
  if (!("price" in patch) && row.price !== undefined) {
    const discounted = row.discountType === "flat" ? (row.discountAmount ?? 0) > 0 : (row.discountPercentage ?? 0) > 0;
    // A price another admin cleared reads as no price: it is compared with
    // the baseline like any other price, so a cleared price never passes for
    // an unchanged one.
    const sale = row.price === null || !discounted ? null : salePrice(row.price, row);
    const freshPair = pairFromStored(row.price, sale);
    if (!samePricePair(freshPair, was.pair)) return true;
  }
  return false;
};

/**
 * Saves one row's edits.
 *
 * @param product The row as the editor loaded it.
 * @param next The draft the merchant typed.
 * @param baseline The values the row held when the merchant started editing it, and the revision they came from.
 * @param loaded The values the loaded row carries, used when the merchant never edited the row.
 * @param options Whether the product has options, the currency's decimal places, and the sale price of a row.
 * @param api The writes to make.
 * @param onProgress Called after every accepted write, with the values and the revision the server holds now.
 * @param messages The words the save reports with.
 */
export async function saveBulkProductRow(
  product: BulkSaveProduct,
  next: BulkEditDraft,
  baseline: BulkEditBaseline | undefined,
  loaded: BulkEditDraft,
  options: { hasOptions: boolean; decimalPlaces: number; salePrice: BulkSalePrice },
  api: BulkSaveApi,
  onProgress: (progress: BulkSaveProgress) => void,
  messages: BulkSaveMessages,
): Promise<BulkSaveProgress> {
  // The values the server holds for this row, and the revision it holds:
  // every accepted write moves them forward, so a retry sends only what the
  // server still misses instead of repeating a write it already applied
  // against a revision it moved past.
  const start = baseline?.draft ?? loaded;
  const acknowledged: BulkEditDraft = { ...start, stock: { ...start.stock }, weight: { ...start.weight } };
  let revision = baseline?.revision ?? product.aggregateRevision;
  // Every report is a snapshot of what the server holds at that moment: a
  // report the editor kept must not change when a later write moves the row
  // on, so the reported values are copied, not shared.
  const persistProgress = () =>
    onProgress({
      acknowledged: {
        ...acknowledged,
        pair: { ...acknowledged.pair },
        stock: { ...acknowledged.stock },
        weight: { ...acknowledged.weight },
      },
      revision,
    });

  const patch = bulkBasePatch(next, acknowledged, options);
  // The revision the baseline came from: a write by another admin since
  // then makes the guarded write fail instead of overwriting it.
  if (Object.keys(patch).length > 0) {
    try {
      revision = await api.writeBase(product.id, revision, patch);
      Object.assign(acknowledged, acknowledgeBasePatch(acknowledged, next, patch));
      persistProgress();
    } catch (error) {
      // A refusal the server sent is authoritative: the row failed, and
      // reading the row again would adopt the value another admin wrote
      // - the weight writes below would then overwrite their change.
      if (!isLostWriteResponse(error)) throw error;
      // The write may have committed even though its response was lost.
      // A fresh row that already holds the patch means the server
      // applied it: carry on with the remaining edits instead of
      // repeating a write against a revision the server moved past.
      const fresh = await api.readRow(product.id);
      if (fresh.error || !fresh.row || !productMatchesBasePatch(fresh.row, patch)) throw error;
      // The revision the fresh row carries is newer than the baseline the
      // editor holds. A field another admin changed in between would be
      // overwritten by the next write without a conflict, so the row fails
      // instead of carrying the newer revision forward.
      if (baseFieldChangedByAnotherAdmin(fresh.row, acknowledged, patch, options.salePrice)) {
        throw new Error(messages.rowChanged);
      }
      revision = fresh.row.aggregateRevision;
      Object.assign(acknowledged, acknowledgeBasePatch(acknowledged, next, patch));
      persistProgress();
    }
  }

  // The weights the server holds right now. A weight write must never
  // overwrite a weight another admin changed since the baseline: the
  // row fails instead, so the merchant decides what to do with the
  // newer value.
  const weightWrites = product.skus.filter((sku) => sku.ships && next.weight[sku.id] !== acknowledged.weight[sku.id]);
  if (weightWrites.length > 0) {
    const current = await api.readRow(product.id);
    if (current.error) throw current.error;
    if (!current.row) throw new Error(messages.rowFailed);
    if (changedSkuWeights(current.row, weightWrites, acknowledged.weight).length > 0) {
      throw new Error(messages.weightChanged);
    }
  }

  // Each weight under the revision the last write left.
  for (const sku of product.skus) {
    if (!sku.ships || next.weight[sku.id] === acknowledged.weight[sku.id]) continue;
    const grams = next.weight[sku.id];
    const rounded = grams === null || grams === undefined ? null : Math.round(grams);
    try {
      revision = await api.writeWeight(product.id, sku.id, revision, rounded);
    } catch (error) {
      // A refusal the server sent is authoritative: the row failed.
      if (!isLostWriteResponse(error)) throw error;
      // The write may have committed even though its response was lost.
      // A fresh row that holds the weight means it landed: carry the
      // row's revision forward, so the next write - and the merchant's
      // retry - does not send the revision the server moved past.
      const fresh = await api.readRow(product.id);
      if (fresh.error || !fresh.row || !productHasSkuWeight(fresh.row, sku.id, rounded)) throw error;
      // The revision the fresh row carries is newer than the baseline the
      // editor holds: a base field another admin changed in between would be
      // overwritten by the next write without a conflict.
      if (baseFieldChangedByAnotherAdmin(fresh.row, acknowledged, {}, options.salePrice)) {
        throw new Error(messages.rowChanged);
      }
      revision = fresh.row.aggregateRevision;
      // The row the editor holds now is newer than the row it checked
      // before the first write. The weights that are still pending have
      // to be checked against it again: another admin may have changed
      // one of them in between, and the next write would overwrite it.
      acknowledged.weight[sku.id] = rounded;
      // Persist the confirmed weight and the fresh revision before the
      // pending-weight check: a conflict below must not lose the fact
      // that this write landed.
      persistProgress();
      const pendingWeights = product.skus.filter(
        (entry) => entry.ships && next.weight[entry.id] !== acknowledged.weight[entry.id],
      );
      if (changedSkuWeights(fresh.row, pendingWeights, acknowledged.weight).length > 0) {
        throw new Error(messages.weightChanged);
      }
    }
    acknowledged.weight[sku.id] = rounded;
    persistProgress();
  }

  for (const sku of product.skus) {
    const newStock = next.stock[sku.id];
    if (!sku.trackInventory || newStock === acknowledged.stock[sku.id] || newStock === null || newStock === undefined) continue;
    await api.writeStock(sku.id, newStock);
    acknowledged.stock[sku.id] = newStock;
    persistProgress();
  }

  return { acknowledged, revision };
}
