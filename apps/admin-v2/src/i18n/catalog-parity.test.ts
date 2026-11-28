// The catalogs the manual COD deposit branch changed: English is the source,
// Bangla must carry every key of it. The catalog type says so, but a cast can
// still drop a key, and a missing Bangla string shows the buyer an English
// label instead of a translation.
import { describe, expect, it } from "vitest";
import { productMessages } from "./products";
import { productBulkEditMessages } from "./product-bulk-edit";
import { paymentsMessages } from "./settings-payments";

const catalogs = [
    ["products", productMessages],
    ["product bulk edit", productBulkEditMessages],
    ["settings payments", paymentsMessages],
] as const;

describe("dashboard message catalogs", () => {
    it.each(catalogs)("%s translates every English key", (_name, catalog) => {
        expect(Object.keys(catalog.bn).sort()).toEqual(Object.keys(catalog.en).sort());
    });
});
