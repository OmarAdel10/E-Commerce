import { translate } from "~/i18n";
import {
  productListDepositPolicyMessages,
  type ProductListDepositPolicyMessageKey,
} from "~/i18n/product-list-deposit-policy";

/**
 * The label the product list shows for a product's cash on delivery deposit
 * policy, in the dashboard's language. A policy the list does not know reads
 * as the inherited one: that is what a product without a policy means.
 */
export function depositPolicyLabel(policy: string | null | undefined): string {
    const key: ProductListDepositPolicyMessageKey = policy === "required"
        ? "depositPolicyRequired"
        : policy === "exempt"
            ? "depositPolicyExempt"
            : "depositPolicyInherit";
    return translate(productListDepositPolicyMessages, key);
}
