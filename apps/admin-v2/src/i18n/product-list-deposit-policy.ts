import { defineMessages } from "./index";
import { productMessages } from "./products";

/**
 * The products list reads the deposit policy filter and its column labels.
 *
 * The product form has its own words, so the list's copy lives here: the edit
 * screen does not load the list's filter.
 */
export const productListDepositPolicyMessages = defineMessages({
  en: {
    ...productMessages.en,
    codDepositPolicyAll: "All",
    codDepositPolicyFilterLabel: "Product deposit policy",
    codDepositPolicyInherit: "Follow store default",
    codDepositPolicyRequired: "Always require deposit",
    codDepositPolicyExempt: "No deposit required",
    filterDepositPolicy: "Filter by product deposit policy",
    columnDepositPolicy: "COD deposit policy",
    depositPolicyRequired: "Required",
    depositPolicyExempt: "Exempt",
    depositPolicyInherit: "Inherit",
  },
  bn: {
    ...productMessages.bn,
    codDepositPolicyAll: "সব",
    codDepositPolicyFilterLabel: "পণ্য ডিপোজিট নীতি",
    codDepositPolicyInherit: "স্টোরের ডিফল্ট অনুসরণ করুন",
    codDepositPolicyRequired: "সবসময় ডিপোজিট প্রয়োজন",
    codDepositPolicyExempt: "ডিপোজিট প্রয়োজন নেই",
    filterDepositPolicy: "পণ্য ডিপোজিট নীতি দিয়ে ফিল্টার করুন",
    columnDepositPolicy: "COD ডিপোজিট নীতি",
    depositPolicyRequired: "প্রয়োজনীয়",
    depositPolicyExempt: "মুক্তি",
    depositPolicyInherit: "অনুসরণ করুন",
  },
});

export type ProductListDepositPolicyMessageKey = keyof typeof productListDepositPolicyMessages.en;
