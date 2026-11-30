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
    codDepositPolicyInherit: "Inherit global",
    codDepositPolicyRequired: "Required",
    codDepositPolicyExempt: "Exempt",
    filterDepositPolicy: "Filter by COD deposit policy",
    columnDepositPolicy: "COD deposit policy",
    depositPolicyRequired: "Required",
    depositPolicyExempt: "Exempt",
    depositPolicyInherit: "Inherit",
  },
  bn: {
    ...productMessages.bn,
    codDepositPolicyAll: "সব",
    codDepositPolicyInherit: "বৈশ্বিক অনুসরণ করুন",
    codDepositPolicyRequired: "প্রয়োজনীয়",
    codDepositPolicyExempt: "মুক্তি",
    filterDepositPolicy: "COD ডিপোজিট নীতি দিয়ে ফিল্টার করুন",
    columnDepositPolicy: "COD ডিপোজিট নীতি",
    depositPolicyRequired: "প্রয়োজনীয়",
    depositPolicyExempt: "মুক্তি",
    depositPolicyInherit: "অনুসরণ করুন",
  },
});

export type ProductListDepositPolicyMessageKey = keyof typeof productListDepositPolicyMessages.en;
