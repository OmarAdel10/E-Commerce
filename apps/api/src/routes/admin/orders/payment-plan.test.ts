import { OpenAPIHono } from "@hono/zod-openapi";
import { createGiftCardCheckoutFixture, DELIVERY, line } from "@scalius/core/testing/gift-card-checkout";
import { describe, expect, it } from "vitest";
import { orderDetailSchema, orderSummarySchema } from "../../../schemas/entities";
import { adminOrderDetailRoutes } from "./detail";
import { adminOrderListRoutes } from "./list";

describe("admin order payment-plan reads", () => {
  it("identifies manual, historical online, and absent plans on real detail and list reads", async () => {
    const fixture = createGiftCardCheckoutFixture();
    try {
      const input = {
        ...DELIVERY,
        shippingCountryCode: "BD",
        items: [line("p_mug", "v_mug", 1, 300)],
      };
      const { orderId } = await fixture.checkout(input, {
        codDeposit: { amount: 100, instructions: "Transfer to the store" },
      });
      const app = new OpenAPIHono();
      app.use("*", async (c, next) => {
        c.set("db" as never, fixture.db as never);
        await next();
      });
      app.route("/orders", adminOrderListRoutes);
      app.route("/orders", adminOrderDetailRoutes);

      async function readOrder() {
        const response = await app.request(`/orders/${orderId}`);
        const body = await response.json() as { data: unknown };
        expect(response.status, JSON.stringify(body)).toBe(200);
        return orderDetailSchema.parse(body.data);
      }

      async function readListedOrder() {
        const response = await app.request("/orders", {}, {});
        const body = await response.json() as { data: { orders: unknown[] } };
        expect(response.status, JSON.stringify(body)).toBe(200);
        return orderSummarySchema.parse(body.data.orders[0]);
      }

      expect(await readOrder()).toMatchObject({
        hasUnverifiedManualDeposit: true,
        paymentPlan: { kind: "manual", status: "pending", depositAmount: 100 },
      });
      expect(await readListedOrder()).toMatchObject({ id: orderId, hasUnverifiedManualDeposit: true });
      const payments = await app.request(`/orders/${orderId}/payments`);
      expect(payments.status).toBe(200);
      const paymentsBody = await payments.json() as { data: { plan: Record<string, unknown> | null } };
      expect(paymentsBody).toMatchObject({
        data: { plan: { kind: "manual", status: "pending", depositAmount: 100 } },
      });
      // The deposit snapshot the plan carries: the configured amount before the
      // cap, the qualifying merchandise it was taken from, and the products
      // that qualified. Staff read them to audit what the buyer was charged.
      expect(paymentsBody.data.plan).toMatchObject({
        codDepositAmountMinor: 10000,
        qualifyingMerchandiseMinor: 30000,
        // The ids arrive as the array they are, not as a JSON string.
        qualifyingProductIds: ["p_mug"],
        instructions: "Transfer to the store",
      });

      fixture.sqlite.prepare("UPDATE payment_plans SET status = 'deposit_paid' WHERE order_id = ?").run(orderId);
      expect(await readOrder()).toMatchObject({
        hasUnverifiedManualDeposit: false,
        paymentPlan: { kind: "manual", status: "deposit_paid" },
      });
      expect(await readListedOrder()).toMatchObject({ hasUnverifiedManualDeposit: false });

      fixture.sqlite.prepare("UPDATE payment_plans SET status = 'cancelled' WHERE order_id = ?").run(orderId);
      expect(await readOrder()).toMatchObject({
        hasUnverifiedManualDeposit: true,
        paymentPlan: { kind: "manual", status: "cancelled" },
      });
      expect(await readListedOrder()).toMatchObject({ hasUnverifiedManualDeposit: true });

      fixture.sqlite.prepare("UPDATE payment_plans SET kind = 'online', status = 'pending' WHERE order_id = ?").run(orderId);
      expect(await readOrder()).toMatchObject({
        hasUnverifiedManualDeposit: false,
        paymentPlan: { kind: "online", status: "pending" },
      });
      expect(await readListedOrder()).toMatchObject({ hasUnverifiedManualDeposit: false });

      fixture.sqlite.prepare("DELETE FROM payment_plans WHERE order_id = ?").run(orderId);
      expect(await readOrder()).toMatchObject({ hasUnverifiedManualDeposit: false, paymentPlan: null });
      expect(await readListedOrder()).toMatchObject({ hasUnverifiedManualDeposit: false });
    } finally {
      fixture.close();
    }
  });

  it("reads a corrupt qualifying product id list as no ids", async () => {
    const fixture = createGiftCardCheckoutFixture();
    try {
      const { orderId } = await fixture.checkout({
        ...DELIVERY,
        shippingCountryCode: "BD",
        items: [line("p_mug", "v_mug", 1, 300)],
      }, {
        codDeposit: { amount: 100, instructions: "Transfer to the store" },
      });
      const app = new OpenAPIHono();
      app.use("*", async (c, next) => {
        c.set("db" as never, fixture.db as never);
        await next();
      });
      app.route("/orders", adminOrderDetailRoutes);

      async function readQualifyingIds() {
        const response = await app.request(`/orders/${orderId}/payments`);
        expect(response.status).toBe(200);
        const body = await response.json() as { data: { plan: { qualifyingProductIds: string[] | null } | null } };
        expect(body.data.plan).not.toBeNull();
        return body.data.plan!.qualifyingProductIds;
      }

      // The deposit snapshot on a plan is frozen once the order is placed.
      expect(() => fixture.sqlite.prepare("UPDATE payment_plans SET qualifying_product_ids = ? WHERE order_id = ?").run('["p_mug", "p_other"]', orderId))
        .toThrow(/immutable/);

      // A list that holds something else than ids keeps the ids it holds.
      // Only a database written before the snapshot was frozen can hold such a
      // row, so the trigger is dropped for the reads below.
      fixture.sqlite.exec("DROP TRIGGER payment_plans_cod_deposit_snapshot_immutable");
      fixture.sqlite.prepare("UPDATE payment_plans SET qualifying_product_ids = ? WHERE order_id = ?").run('["p_mug", 42, null]', orderId);
      expect(await readQualifyingIds()).toEqual(["p_mug"]);

      // No stored list at all reads as no ids at all.
      fixture.sqlite.prepare("UPDATE payment_plans SET qualifying_product_ids = NULL WHERE order_id = ?").run(orderId);
      expect(await readQualifyingIds()).toBeNull();

      // A stored value that is not JSON, or JSON that is not a list, cannot
      // reach the database: the column's check constraint refuses both. The
      // reader still treats them as no ids, so a database written before the
      // constraint cannot break the order view.
      expect(() => fixture.sqlite.prepare("UPDATE payment_plans SET qualifying_product_ids = ? WHERE order_id = ?").run("not json", orderId))
        .toThrow(/CHECK constraint failed/);
      expect(() => fixture.sqlite.prepare("UPDATE payment_plans SET qualifying_product_ids = ? WHERE order_id = ?").run('{"product":"p_mug"}', orderId))
        .toThrow(/CHECK constraint failed/);
    } finally {
      fixture.close();
    }
  });

  it("reports no plan for an order that carries no deposit", async () => {
    const fixture = createGiftCardCheckoutFixture();
    try {
      const { orderId } = await fixture.checkout({
        ...DELIVERY,
        shippingCountryCode: "BD",
        items: [line("p_mug", "v_mug", 1, 300)],
      });
      const app = new OpenAPIHono();
      app.use("*", async (c, next) => {
        c.set("db" as never, fixture.db as never);
        await next();
      });
      app.route("/orders", adminOrderDetailRoutes);

      const response = await app.request(`/orders/${orderId}/payments`);
      expect(response.status).toBe(200);
      // An order without a deposit has no plan at all, so there is no snapshot
      // to read: the route says so instead of inventing one.
      expect(await response.json()).toMatchObject({ data: { plan: null } });
    } finally {
      fixture.close();
    }
  });
});
