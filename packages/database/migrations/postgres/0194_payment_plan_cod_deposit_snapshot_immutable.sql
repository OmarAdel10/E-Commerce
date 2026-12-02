-- The manual COD deposit snapshot on a payment plan records the authority
-- the order was placed with: the qualifying merchandise, the qualifying
-- product ids and the configured deposit amount before capping. Once the
-- order exists that authority is history: rewriting it would change the
-- audit trail of an order that was already deposited, collected, cancelled
-- or refunded. The trigger only fires when the snapshot itself changes, so
-- the payment plan lifecycle (deposit paid, balance paid, cancelled) stays
-- writable.
-- The trigger is dropped before it is created, so the migration can be
-- replayed over a database that already carries it.
DROP TRIGGER IF EXISTS "payment_plans_cod_deposit_snapshot_immutable" ON "payment_plans";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."payment_plans_cod_deposit_snapshot_immutable_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."qualifying_merchandise_minor" IS DISTINCT FROM OLD."qualifying_merchandise_minor"
  OR NEW."qualifying_product_ids" IS DISTINCT FROM OLD."qualifying_product_ids"
  OR NEW."cod_deposit_amount" IS DISTINCT FROM OLD."cod_deposit_amount"), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'payment plan deposit snapshot is immutable';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE TRIGGER "payment_plans_cod_deposit_snapshot_immutable"
BEFORE UPDATE OF "qualifying_merchandise_minor", "qualifying_product_ids", "cod_deposit_amount" ON "payment_plans"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."payment_plans_cod_deposit_snapshot_immutable_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (194, '0194_payment_plan_cod_deposit_snapshot_immutable', '9a1c0716cbaeea008f43815ee5db2df0e2ee2704ead6002798aa5abb6a94ae95');
