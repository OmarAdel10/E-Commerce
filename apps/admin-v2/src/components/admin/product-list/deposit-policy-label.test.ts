import { describe, expect, it } from "vitest";
import { depositPolicyLabel } from "./deposit-policy-label";

describe("deposit policy label", () => {
    it("names the required policy", () => {
        expect(depositPolicyLabel("required")).toBe("Required");
    });

    it("names the exempt policy", () => {
        expect(depositPolicyLabel("exempt")).toBe("Exempt");
    });

    it("names the inherited policy", () => {
        expect(depositPolicyLabel("inherit")).toBe("Inherit");
    });

    it("reads a missing policy as the inherited one", () => {
        expect(depositPolicyLabel(null)).toBe("Inherit");
        expect(depositPolicyLabel(undefined)).toBe("Inherit");
    });

    it("reads a policy the list does not know as the inherited one", () => {
        expect(depositPolicyLabel("something-else")).toBe("Inherit");
    });
});
