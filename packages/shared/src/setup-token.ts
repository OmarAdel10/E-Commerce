/**
 * First-admin setup token contract.
 *
 * `POST /api/v1/setup` always requires this header to equal the HKDF-derived
 * `ADMIN_SETUP_TOKEN` (purpose label `admin-setup`). The legacy Platform
 * setting `setupTokenRequired` is retained for compatibility but never
 * disables the requirement, even when Platform config is unavailable.
 * Automation derives the same value from `SCALIUS_SECRET` with
 * `scripts/derive-runtime-secret.mjs`. The token is never logged, echoed, or
 * stored.
 */
export const ADMIN_SETUP_TOKEN_HEADER = "X-Scalius-Setup-Token";
