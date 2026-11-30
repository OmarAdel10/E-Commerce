// The catalogs the manual COD deposit branch changed: English is the source,
// Bangla must carry every key of it. The catalog type says so, but a cast can
// still drop a key, and a missing Bangla string shows the buyer an English
// label instead of a translation.
import { describe, expect, it } from "vitest";
import { productMessages } from "./products";
import { productDepositPolicyMessages } from "./product-deposit-policy";
import { productListDepositPolicyMessages } from "./product-list-deposit-policy";
import { productBulkEditMessages } from "./product-bulk-edit";
import { paymentsMessages } from "./settings-payments";
import type { MessageCatalog } from "./index";

// The catalogs differ in their keys, so they share one wide shape here: the
// test walks every key of each catalog by name.
const catalogs: ReadonlyArray<readonly [string, MessageCatalog<string>]> = [
    ["products", productMessages],
    ["product deposit policy", productDepositPolicyMessages],
    ["product list deposit policy", productListDepositPolicyMessages],
    ["product bulk edit", productBulkEditMessages],
    ["settings payments", paymentsMessages],
];

describe("dashboard message catalogs", () => {
    it.each(catalogs)("%s translates every English key", (_name, catalog) => {
        expect(Object.keys(catalog.bn).sort()).toEqual(Object.keys(catalog.en).sort());
    });

    it.each(catalogs)("%s translates its English values", (_name, catalog) => {
        // A Bangla value that repeats the English one shows the buyer an
        // untranslated label. Only names that stay in Latin in Bangla are
        // allowed to repeat.
        const latinOnly = new Set(["sku", "stripe", "netTermsTagsPlaceholder"]);
        const untranslated = Object.keys(catalog.en).filter(
            (key) => catalog.en[key] === catalog.bn[key] && !latinOnly.has(key),
        );
        expect(untranslated).toEqual([]);
    });
});
