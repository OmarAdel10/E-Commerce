-- Snapshot the manual COD deposit calculation authority on the payment plan
-- so the order's deposit terms can be audited after settings or product
-- policies change. `qualifying_merchandise_minor` is the qualifying
-- merchandise value used as the deposit basis; `qualifying_product_ids` is
-- the JSON array of product ids that qualified. `cod_deposit_amount` is the
-- originally configured deposit amount before capping, so historical order
-- authority can distinguish a merchant who configured 200 EGP but was capped
-- at 150 EGP from one who configured 150 EGP.
ALTER TABLE `payment_plans` ADD `qualifying_merchandise_minor` integer NOT NULL DEFAULT 0 CONSTRAINT `payment_plans_qualifying_merchandise_minor_check` CHECK (qualifying_merchandise_minor >= 0);
--> statement-breakpoint
ALTER TABLE `payment_plans` ADD `qualifying_product_ids` text CONSTRAINT `payment_plans_qualifying_product_ids_check` CHECK (`qualifying_product_ids` IS NULL OR (json_valid(`qualifying_product_ids`) AND json_type(`qualifying_product_ids`) = 'array' AND length(`qualifying_product_ids`) <= 65536));
--> statement-breakpoint
ALTER TABLE `payment_plans` ADD `cod_deposit_amount` integer NOT NULL DEFAULT 0 CONSTRAINT `payment_plans_cod_deposit_amount_check` CHECK (cod_deposit_amount >= 0);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (193, '0193_payment_plan_cod_deposit_snapshot', '77100a447fc7be85e54f5613c601f6a28dae169835dbbd8600e52e4346c0a9ef');
