import { defineMessages } from "./index";
import { productMessages } from "./products";

/**
 * The deposit policy card loads with the product form, so its words load
 * with it and the products list does not pay for them.
 */
export const productDepositPolicyMessages = defineMessages({
  en: {
    ...productMessages.en,
    depositPolicy: "Manual COD deposit policy",
    depositPolicyHelp: "Whether this product requires a manual cash-on-delivery deposit before fulfilment. Inherit follows the global default; required always requires one; exempt never requires one. Only qualifying products count toward the deposit amount.",
    inheritGlobal: "Inherit global settings",
    inheritGlobalHelp: "Follows the default product policy set in checkout settings.",
    requireDeposit: "Require deposit",
    requireDepositHelp: "This product always requires a manual COD deposit.",
    exemptFromDeposit: "Do not require deposit",
    exemptFromDepositHelp: "This product never requires a manual COD deposit.",
  },
  bn: {
    ...productMessages.bn,
    depositPolicy: "ম্যানুয়াল ক্যাশ অন ডেলিভারি ডিপোজিট নীতি",
    depositPolicyHelp: "এই প্রোডাক্টের জন্য ক্যাশ অন ডেলিভারি ডিপোজিট লাগবে কিনা তা নির্দেশ করুন। অনুসরণ করুন গ্লোবাল ডিফল্ট অনুসরণ করে; প্রয়োজনীয় সবসময় ডিপোজিট লাগে; মুক্তি কখনো লাগে না। ডিপোজিটের পরিমাণের জন্য শুধু যোগ্য পণ্যগুলো গণনা করা হয়।",
    inheritGlobal: "গ্লোবাল সেটিংস অনুসরণ করুন",
    inheritGlobalHelp: "চেকআউট সেটিংসের ডিফল্ট পণ্য নীতিটি অনুসরণ করে।",
    requireDeposit: "ডিপোজিট প্রয়োজন",
    requireDepositHelp: "এই প্রোডাক্টের জন্য সবসময় ম্যানুয়াল COD ডিপোজিট প্রয়োজন।",
    exemptFromDeposit: "ডিপোজিট থেকে মুক্তি",
    exemptFromDepositHelp: "এই প্রোডাক্টের জন্য কখনো ম্যানুয়াল COD ডিপোজিট প্রয়োজন নেই।",
  },
});
