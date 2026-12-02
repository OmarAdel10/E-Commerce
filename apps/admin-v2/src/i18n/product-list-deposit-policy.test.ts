// The products list filter reads the deposit policy a product stores, not the
// policy checkout ends up applying: an inherited product follows the store
// default at checkout. The copy has to say that, or a merchant reads the
// filter as the checkout requirement.
import { describe, expect, it } from "vitest";
import { productListDepositPolicyMessages } from "./product-list-deposit-policy";

describe("product list deposit policy copy", () => {
  it("names the control after the stored product policy", () => {
    expect(productListDepositPolicyMessages.en.codDepositPolicyFilterLabel).toBe("Product deposit policy");
  });

  it("spells out what each stored override means", () => {
    expect(productListDepositPolicyMessages.en.codDepositPolicyInherit).toBe("Follow store default");
    expect(productListDepositPolicyMessages.en.codDepositPolicyRequired).toBe("Always require deposit");
    expect(productListDepositPolicyMessages.en.codDepositPolicyExempt).toBe("No deposit required");
  });

  it("keeps the unfiltered choice", () => {
    expect(productListDepositPolicyMessages.en.codDepositPolicyAll).toBe("All");
  });
});
