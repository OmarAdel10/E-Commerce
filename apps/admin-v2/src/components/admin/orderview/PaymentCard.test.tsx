// @vitest-environment happy-dom

import { postApiV1AdminResourcesOrdersByIdPayments } from "@scalius/api-client/sdk";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PermissionProvider } from "~/contexts/PermissionContext";
import { orderPaymentsQueryOptions } from "~/lib/api-query-options/orders";
import { currencyQuery } from "~/lib/api-query-options/settings-screens";
import { PaymentCard } from "./PaymentCard";
import type { Order } from "./types";

vi.mock(import("@scalius/api-client/sdk"), async (importOriginal) => ({
  ...await importOriginal(),
  postApiV1AdminResourcesOrdersByIdPayments: vi.fn(),
}));
vi.mock("~/hooks/use-hydrated", () => ({
  useHydrated: () => true,
}));

const pendingPlan = {
  kind: "manual",
  status: "pending",
  totalAmount: 350,
  depositAmount: 100,
  balanceDue: 250,
  balanceDueDate: null,
  depositPaidAt: null,
  balancePaidAt: null,
  createdAt: null,
  updatedAt: null,
};

function paymentCard(client: QueryClient, override: Partial<Order> = {}, canRecord = true) {
  const order: Order = {
    id: "order_1",
    version: 1,
    customerName: "Buyer",
    customerPhone: null,
    customerEmail: null,
    customerId: null,
    shippingAddress: "House 1",
    city: "Dhaka",
    zone: "North",
    area: null,
    notes: null,
    discountAmount: null,
    discounts: [],
    appRiskChecks: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    items: [],
    paymentMethod: "cod",
    paymentStatus: "unpaid",
    status: "pending",
    paymentPlan: pendingPlan,
    shippingCharge: 50,
    totalAmount: 350,
    paidAmount: 0,
    balanceDue: 350,
    orderNumber: 1,
    archivedAt: null,
    channel: "online_store",
    channelSource: null,
    refundDue: 0,
    refundedAmount: 0,
    editReadiness: {
      items: { allowed: true, reason: null },
      details: { allowed: true, reason: null },
    },
    ...override,
  };
  return (
    <QueryClientProvider client={client}>
      <PermissionProvider permissions={canRecord ? ["orders.record_payment"] : []}>
        <PaymentCard order={order} />
      </PermissionProvider>
    </QueryClientProvider>
  );
}

function renderOrder(override: Partial<Order> = {}, canRecord = true) {
  return renderToStaticMarkup(paymentCard(new QueryClient(), override, canRecord));
}

describe("PaymentCard manual COD deposit", () => {
  it("renders the required deposit amount and a Record deposit action for staff with permission", () => {
    const markup = renderOrder();
    expect(markup).toContain("Deposit required before dispatch");
    expect(markup).toContain("100.00");
    expect(markup).toContain("Record deposit");
  });

  it("shows the pending requirement without an action to staff lacking permission", () => {
    const markup = renderOrder({}, false);
    expect(markup).toContain("Deposit required before dispatch");
    expect(markup).not.toContain("Record deposit");
  });

  it.each([
    { status: "cancelled" },
    { paymentPlan: { ...pendingPlan, kind: "online" } },
  ])("omits the manual deposit section for %o", (override) => {
    expect(renderOrder(override)).not.toContain("data-cod-deposit");
  });

  it("rejects a mismatched amount and retries a lost response with the same deposit request", async () => {
    // Warm the real dialog module so assertions do not depend on the speed of
    // Vitest's on-demand transforms while the full suite is running.
    await import("./RecordPaymentDialog");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    // Deliver query notifications inside React's act instead of racing timers.
    notifyManager.setScheduler(queueMicrotask);
    const record = vi.mocked(postApiV1AdminResourcesOrdersByIdPayments);
    record.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          payment: {
            id: "payment_1",
            orderId: "order_1",
            status: "succeeded",
            method: "bank_transfer",
            type: "deposit",
            currency: "USD",
            amountMinor: 10_000,
            settlementCurrency: "USD",
            settlementAmountMinor: 10_000,
            providerRef: null,
            createdAt: "2026-01-01T01:00:00Z",
            updatedAt: "2026-01-01T01:00:00Z",
          },
        },
      },
      request: new Request("https://admin-api.invalid"),
      response: new Response(null, { status: 201 }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: "static" } } });
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "USD", currencySymbol: "$" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: null,
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      await act(async () => root.render(paymentCard(client, { currencyCode: "USD", currencyDecimalPlaces: 2 })));
      const trigger = container.querySelector<HTMLButtonElement>("[data-cod-deposit] button")!;
      await act(async () => trigger.click());
      await act(async () => vi.dynamicImportSettled());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.querySelector("h2")?.textContent).toBe("Record deposit");
      const amount = dialog.querySelector<HTMLInputElement>("#recordPaymentAmount")!;
      const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(amount.value).toBe("100.00");

      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setValue.call(amount, "99");
        amount.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => submit.click());
      expect(amount.getAttribute("aria-invalid")).toBe("true");
      expect(dialog.textContent).toContain("The deposit must be exactly");
      expect(record).not.toHaveBeenCalled();

      await act(async () => {
        setValue.call(amount, "100");
        amount.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => submit.click());
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Couldn't reach the server.");
      const first = record.mock.calls[0]?.[0];
      expect(first).toEqual({
        path: { id: "order_1" },
        headers: { "idempotency-key": expect.stringMatching(/^record-payment-/) },
        body: { amountMinor: 10_000, via: "bank_transfer", paymentType: "deposit", expectedRevision: 1 },
      });

      await act(async () => submit.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls[1]?.[0]).toEqual(first);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      container.remove();
      notifyManager.setScheduler((callback) => setTimeout(callback, 0));
      vi.unstubAllGlobals();
    }
  });

  it("renders the saved deposit snapshot from the payments plan", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 100,
        balanceDue: 250,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 10000,
        percent: null,
        instructions: "Transfer to bKash 01712345678",
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: {
        items: { allowed: true, reason: null },
        details: { allowed: true, reason: null },
      },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    expect(markup).toContain("Saved deposit terms");
    expect(markup).toContain("Configured deposit");
    expect(markup).toContain("Deposit due");
    expect(markup).toContain("Qualifying merchandise");
    expect(markup).toContain("Remaining balance on delivery");
    expect(markup).toContain("Deposit status");
    expect(markup).toContain("Deposit instructions");
    expect(markup).toContain("Qualifying products");
    expect(markup).toContain("Transfer to bKash 01712345678");
    expect(markup).toContain("Mug");
    expect(markup).toContain("/admin/products/p_mug/edit");
    // Existing action section preserved
    expect(markup).toContain("Deposit required before dispatch");
    expect(markup).toContain("Record deposit");
  });

  it("renders saved snapshot for a cancelled order without an action", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "cancelled",
        totalAmount: 350,
        depositAmount: 100,
        balanceDue: 250,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 10000,
        percent: null,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      ...{ id: "order_1", version: 1, customerName: "Buyer", customerPhone: null, customerEmail: null, customerId: null,
        shippingAddress: "House 1", city: "Dhaka", zone: "North", area: null, notes: null, discountAmount: null,
        discounts: [], appRiskChecks: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
        items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
        paymentMethod: "cod", paymentStatus: "unpaid", status: "cancelled", paymentPlan: pendingPlan,
        shippingCharge: 50, totalAmount: 350, paidAmount: 0, balanceDue: 350, orderNumber: 1,
        archivedAt: null, channel: "online_store", channelSource: null, refundDue: 0, refundedAmount: 0,
        editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
      },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    // Historical snapshot still visible
    expect(markup).toContain("Saved deposit terms");
    expect(markup).toContain("Configured deposit");
    expect(markup).toContain("Deposit status");
    // No action section for cancelled
    expect(markup).not.toContain("Record deposit");
    expect(markup).not.toContain("data-cod-deposit");
  });

  it("shows a legacy note when no snapshot data exists", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 100,
        balanceDue: 250,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 0,
        percent: null,
        instructions: null,
        qualifyingMerchandiseMinor: 0,
        qualifyingProductIds: null,
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: {
        items: { allowed: true, reason: null },
        details: { allowed: true, reason: null },
      },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    // Legacy note shown instead of misleading zeros
    expect(markup).toContain("No saved deposit terms were recorded for this order.");
    // Actual/status still preserved
    expect(markup).toContain("Deposit status");
    expect(markup).toContain("Pending");
  });

  it("renders percentage deposit with no cap", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 30,
        balanceDue: 320,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 3000,
        percent: 10,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    expect(markup).toContain("Deposit percentage");
    expect(markup).toContain("10%");
    expect(markup).toContain("Calculated before cap");
    expect(markup).toContain("৳30.00");
    expect(markup).toContain("Deposit due");
    expect(markup).toContain("৳30.00");
    expect(markup).toContain("Qualifying merchandise");
    expect(markup).toContain("Remaining balance on delivery");
    expect(markup).not.toContain("Configured deposit");
  });

  it("renders percentage deposit where calculated amount equals actual due", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 60,
        balanceDue: 290,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 6000,
        percent: 20,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    expect(markup).toContain("Deposit percentage");
    expect(markup).toContain("20%");
    expect(markup).toContain("Calculated before cap");
    expect(markup).toContain("৳60.00");
    expect(markup).toContain("Deposit due");
    expect(markup).toContain("৳60.00");
    expect(markup).toContain("Qualifying merchandise");
    expect(markup).toContain("Remaining balance on delivery");
    expect(markup).not.toContain("Configured deposit");
  });

  it("renders fixed deposit with no cap", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 50,
        balanceDue: 300,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 5000,
        percent: null,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    expect(markup).toContain("Configured deposit");
    expect(markup).toContain("৳50.00");
    expect(markup).toContain("Deposit due");
    expect(markup).toContain("৳50.00");
    expect(markup).toContain("Qualifying merchandise");
    expect(markup).toContain("Remaining balance on delivery");
    expect(markup).not.toContain("Calculated before cap");
    expect(markup).not.toContain("Deposit percentage");
  });

  it("renders fixed deposit where configured amount is capped", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 300,
        balanceDue: 50,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 40000,
        percent: null,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    expect(markup).toContain("Configured deposit");
    expect(markup).toContain("৳400.00");
    expect(markup).toContain("Deposit due");
    expect(markup).toContain("৳300.00");
    expect(markup).not.toContain("Calculated before cap");
    expect(markup).not.toContain("Deposit percentage");
    expect(markup).not.toContain("Calculated before cap");
    expect(markup).not.toContain("Deposit percentage");
  });

  it("distinguishes calculated amount from actual deposit due", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 300,
        balanceDue: 50,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 40000,
        percent: null,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    // Configured amount (before cap) is ৳400.00
    expect(markup).toContain("Configured deposit");
    expect(markup).toContain("৳400.00");
    // Actual deposit due is ৳300.00 (different from configured, capped at qualifying)
    expect(markup).toContain("Deposit due");
    expect(markup).toContain("৳300.00");
    // Verify the two amounts are distinct in the markup
    const configuredIndex = markup.indexOf("Configured deposit");
    const dueIndex = markup.indexOf("Deposit due");
    expect(configuredIndex).toBeGreaterThanOrEqual(0);
    expect(dueIndex).toBeGreaterThanOrEqual(0);
    expect(configuredIndex).not.toBe(dueIndex);
  });

  it("renders special characters in instructions as normal text", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 50,
        balanceDue: 300,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 5000,
        percent: null,
        instructions: "Pay & Co. <bkash> 01712345678 > confirm",
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [{ id: "li_1", productId: "p_mug", variantId: "v_mug", quantity: 1, price: 100, productName: "Mug & Co.", productImage: null, variantLabel: null, fulfillmentType: "ship", fulfilledQuantity: 0 }],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    // React escapes JSX text nodes for safety: & → &amp;, < → &lt;, > → &gt;
    // When rendered by a browser, these show as normal text (&, <, >).
    // The key is no double-escaping (&amp; would show as "&amp;" to users).
    expect(markup).toContain("Pay &amp; Co. &lt;bkash&gt; 01712345678 &gt; confirm");
    expect(markup).toContain("Mug &amp; Co.");
    // Not double-escaped: escapeHtml would have produced &amp;amp; etc.
    expect(markup).not.toContain("&amp;amp;");
    expect(markup).not.toContain("&lt;lt;");
    expect(markup).not.toContain("&gt;gt;");
    // No raw HTML injection
    expect(markup).not.toContain("<bkash>");
    expect(markup).not.toContain("dangerouslySetInnerHTML");
  });

  it("renders product ID fallback as normal text with special characters", () => {
    const client = new QueryClient();
    client.setQueryData(currencyQuery.queryKey, { currencyCode: "BDT", currencySymbol: "৳" });
    client.setQueryData(orderPaymentsQueryOptions("order_1").queryKey, {
      payments: [],
      plan: {
        id: "plan_1",
        orderId: "order_1",
        kind: "manual",
        status: "pending",
        totalAmount: 350,
        depositAmount: 50,
        balanceDue: 300,
        paidAmount: 0,
        balanceDueDate: null,
        depositPaidAt: null,
        balancePaidAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        codDepositAmountMinor: 5000,
        percent: null,
        instructions: null,
        qualifyingMerchandiseMinor: 30000,
        qualifyingProductIds: ["p_mug&1"],
      },
      refundAttempts: [],
      activeRefundOperation: null,
      paymentWebhookIssues: [],
      paymentSessionAttempts: [],
      refundSources: [],
    });
    const order: Order = {
      id: "order_1",
      version: 1,
      customerName: "Buyer",
      customerPhone: null,
      customerEmail: null,
      customerId: null,
      shippingAddress: "House 1",
      city: "Dhaka",
      zone: "North",
      area: null,
      notes: null,
      discountAmount: null,
      discounts: [],
      appRiskChecks: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      items: [],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      status: "pending",
      paymentPlan: pendingPlan,
      shippingCharge: 50,
      totalAmount: 350,
      paidAmount: 0,
      balanceDue: 350,
      orderNumber: 1,
      archivedAt: null,
      channel: "online_store",
      channelSource: null,
      refundDue: 0,
      refundedAmount: 0,
      editReadiness: { items: { allowed: true, reason: null }, details: { allowed: true, reason: null } },
    };
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <PermissionProvider permissions={["orders.record_payment"]}>
          <PaymentCard order={order} />
        </PermissionProvider>
      </QueryClientProvider>
    );
    // React escapes & → &amp; in JSX text nodes; browser renders &amp; as &
    expect(markup).toContain("p_mug&amp;1");
    expect(markup).not.toContain("p_mug&amp;amp;1");
    // No raw HTML injection
    expect(markup).not.toContain("dangerouslySetInnerHTML");
  });
});
