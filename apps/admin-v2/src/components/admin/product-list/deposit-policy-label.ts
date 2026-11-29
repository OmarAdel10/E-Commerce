import { translate } from "~/i18n";
import { productMessages, type ProductMessageKey } from "~/i18n/products";

/**
 * The label the product list shows for a product's cash on delivery deposit
 * policy, in the dashboard's language. A policy the list does not know reads
 * as the inherited one: that is what a product without a policy means.
 */
export function depositPolicyLabel(policy: string | null | undefined): string {
    const key: ProductMessageKey = policy === "required"
        ? "depositPolicyRequired"
        : policy === "exempt"
            ? "depositPolicyExempt"
            : "depositPolicyInherit";
    return translate(productMessages, key);
}
