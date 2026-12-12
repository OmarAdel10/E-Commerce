-- Product-level manual COD deposit policy. Every product explicitly opts into,
-- inherits or is exempt from the merchant's manual COD deposit feature. The
-- global `codDepositEnabled` setting remains the master switch: a product
-- policy can never activate deposits when the feature is disabled. Existing
-- products default to `inherit` (follow the global default), preserving the
-- previous all-products-required behavior for merchants who already enabled
-- manual COD deposits.
-- SQLite cannot add a constraint to a column that already exists, so the
-- CHECK constraint rides on the new column; SQLite enforces it on writes and
-- carries its name in the table schema, like the PostgreSQL sidecar.
ALTER TABLE `products` ADD `cod_deposit_policy` text NOT NULL DEFAULT 'inherit' CONSTRAINT `products_cod_deposit_policy_check` CHECK (cod_deposit_policy IN ('inherit', 'required', 'exempt'));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (191, '0191_product_cod_deposit_policy', '653106dbcb2f444f5d7d68a24fe06960b5b5e1700ac2699a20f614b828fa8960');
