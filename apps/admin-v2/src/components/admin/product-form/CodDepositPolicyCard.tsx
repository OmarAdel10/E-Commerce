// Manual COD deposit policy: a radio group with inherit / required / exempt.
// The card stores the policy on the product. The effective policy is resolved
// at checkout, where inherit follows the global default.
import React from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ChoiceField } from "~/components/ui/field";
import { useMessages } from "~/i18n";
import { productDepositPolicyMessages } from "~/i18n/product-deposit-policy";
import type { ProductFormValues } from "./types";

export function CodDepositPolicyCard({ form, readOnly }: {
  form: UseFormReturn<ProductFormValues>;
  readOnly: boolean;
}) {
  const t = useMessages(productDepositPolicyMessages);
  const codDepositPolicy = useWatch({ control: form.control, name: "codDepositPolicy" });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("depositPolicy")}</CardTitle>
        <CardDescription>{t("depositPolicyHelp")}</CardDescription>
      </CardHeader>
      <CardContent>
        <RadioGroup
          value={codDepositPolicy ?? "inherit"}
          onValueChange={(value) => form.setValue("codDepositPolicy", value as "inherit" | "required" | "exempt", { shouldDirty: true })}
          disabled={readOnly}
          aria-label={t("depositPolicy")}
        >
          <ChoiceField
            id="cod-deposit-policy-inherit"
            label={t("inheritGlobal")}
            help={t("inheritGlobalHelp")}
            control={<RadioGroupItem id="cod-deposit-policy-inherit" value="inherit" aria-describedby="cod-deposit-policy-inherit-help" />}
          />
          <ChoiceField
            id="cod-deposit-policy-required"
            label={t("requireDeposit")}
            help={t("requireDepositHelp")}
            control={<RadioGroupItem id="cod-deposit-policy-required" value="required" aria-describedby="cod-deposit-policy-required-help" />}
          />
          <ChoiceField
            id="cod-deposit-policy-exempt"
            label={t("exemptFromDeposit")}
            help={t("exemptFromDepositHelp")}
            control={<RadioGroupItem id="cod-deposit-policy-exempt" value="exempt" aria-describedby="cod-deposit-policy-exempt-help" />}
          />
        </RadioGroup>
      </CardContent>
    </Card>
  );
}
