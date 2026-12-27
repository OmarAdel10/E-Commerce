# Automated and managed deployments

This page is for operators who run a control plane that installs, upgrades and operates many Scalius stores without a person at a terminal. It describes seven opt-in contracts. A manual install does not change.

Every contract:

- is off by default, so an existing store behaves as before (contract 1, the first-admin setup token, is always enforced);
- works on D1, TursoDB and PostgreSQL;
- adds no Wrangler `vars` and no installed secret. Every key is HKDF-derived from `SCALIUS_SECRET`, and every flag lives in the Platform settings document;
- never logs, echoes or returns a derived secret from a Worker.

## Platform settings

Contracts 1, 2 and 4 are fields of the `platform` settings document. Set contracts 2 and 4 in the dashboard or through the API; the contract 1 `setupTokenRequired` field is legacy and API-only — it never disables the always-required first-admin key.

| Field | Dashboard location |
|-------|--------------------|
| `setupTokenRequired` | Legacy — no dashboard control; first-admin setup always requires the derived key |
| `identityHandoff` (`enabled`, `issuer`, `audience`, `jwksUrl`, `localLoginDisabled`) | Settings > Advanced > Sign-in and access > "Single sign-on" |
| `dashboardUrl` | Settings > Store details > Web addresses > "Dashboard address" |

Through the API, send `PUT /api/v1/admin/settings/platform` with the fields to change and the `expectedRevision` that `GET /api/v1/admin/settings/platform` returned. A stale revision is a 409. The public `GET /api/v1/platform` (no-store) returns the four origins and both flags.

## Deriving the automation keys

Three purpose labels are reserved for automation. The control plane derives each key from the `SCALIUS_SECRET` that the Workers already hold.

| Purpose label | Derived name | Used for |
|---------------|--------------|----------|
| `admin-setup` | `ADMIN_SETUP_TOKEN` | the `X-Scalius-Setup-Token` header value |
| `front-proxy` | `FRONT_PROXY_SECRET` | the HMAC key that signs forwarded host, proto and client IP |
| `identity-handoff` | `IDENTITY_HANDOFF_SECRET` | the HS256 key that signs dashboard handoff tokens |

```bash
printf %s "$SCALIUS_SECRET" | pnpm secret:derive --purpose admin-setup --stdin
```

- The tool reads the master secret from a hidden prompt, from standard input (`--stdin`), or from the environment (`--from-env`). It never accepts the secret as an argument. `--json` prints the name, purpose and value as JSON.
- The tool derives only these three purposes. It refuses the session, JWT, service-token, agent-pepper and customer-session keys, which only a Worker needs.
- Rotating `SCALIUS_SECRET` rotates all three keys at once.

## 1. First-admin setup token

A new store has no administrator, and `POST /api/v1/setup` claims the first account. The endpoint always requires the derived `ADMIN_SETUP_TOKEN` in `X-Scalius-Setup-Token`, including when `PLATFORM_CONFIG` is undefined, a saved Platform setting has `setupTokenRequired: false`, or the request is loopback-local. The legacy `setupTokenRequired` field is retained for settings and API compatibility but never disables this gate. `pnpm run deploy` prints the token after the API deploy while the store has no admin, derived from `SCALIUS_SECRET` in its environment or typed at a hidden prompt:

```text
POST /api/v1/setup
X-Scalius-Setup-Token: <derived admin-setup value>
```

- The endpoint answers 403 when an administrator already exists. A wrong or missing token is also a 403 (`A valid setup token is required to complete first-admin setup.`).
- The setup rate limit applies first, so token guesses stay bounded. The token comparison runs in constant time over SHA-256 digests. A rejected attempt logs the client IP and nothing else.
- If the Worker cannot read `ADMIN_SETUP_TOKEN` (or derive it from `SCALIUS_SECRET`), setup answers 503. It never fails open.
- `GET /api/v1/setup` returns `{ adminExists, setupTokenRequired: true }`, so a control plane can check whether an administrator already exists.
- When `SCALIUS_SECRET` is present in the deploy environment, `pnpm run deploy` prints the derived setup key to stdout while the store has no admin. In CI or shared-log deploys this can land in build logs; keep `SCALIUS_SECRET` out of shared deploy environments and clear logs and terminal scrollback after first-admin setup. The print is intentional for control planes that capture stdout.

### Initial API deployment (`--bootstrap`)

An initial API deployment has no Platform configuration yet, so normal `/readyz` verification cannot pass until the first admin and store setup are completed. Pass `--bootstrap` to keep every build, migration, deploy and deployment-list check, verify live `/api/v1/health`, and defer only `/api/v1/readyz` with an explicit notice:

```bash
pnpm run deploy --only api --bootstrap --api-url https://api.example.com --yes
```

- `--bootstrap` requires an explicit public API origin (`--api-url` or `MAVEN_API_URL`; `SCALIUS_API_URL` is accepted as a fallback).
- It applies only to D1 API Worker deployments. It cannot be combined with `--only storefront`, `--migrate-only`, `--local`, `--health-only`, or an external database provider; incompatible combinations fail before any remote operation.
- `--bootstrap` still proves the latest Wrangler deployment serves one version at 100% and verifies `/api/v1/health`; an unhealthy API fails the deploy. It never skips all live verification.
- Normal deploys (without `--bootstrap`) keep full `/api/v1/health` and `/api/v1/readyz` verification. After Platform configuration and first-admin setup are complete, run a normal deployment verification without `--bootstrap` to prove `/readyz`.

## 2. Trusted external identity handoff

When the operator's identity provider owns administrator identity, administrators hold no second password. The dashboard accepts a short-lived signed token, creates a normal session from it, and writes an audit row.

To set it up, set `identityHandoff.issuer` and `identityHandoff.audience` (add `jwksUrl` for asymmetric signing), then set `identityHandoff.enabled` to `true`. The Platform settings refuse `enabled` without an issuer and an audience. Optionally set `localLoginDisabled` to turn off password sign-in. It works only while the handoff is enabled, and turning the handoff off turns password sign-in back on, so a store cannot lock itself out.

Both endpoints sit under the dashboard base path (`<dashboardUrl>`, see contract 4). They need no session: the signed token is the credential.

| Endpoint | Method | Effect |
|----------|--------|--------|
| `<dashboardUrl>/api/auth/handoff?token=...` | GET | Verify the token, upsert the administrator, create a session, redirect to `<dashboardUrl>/admin`. |
| `<dashboardUrl>/api/auth/handoff/revoke` | POST | Body `{ "token": "..." }`. Revoke all sessions of that administrator and optionally suspend the account. |

- Each endpoint allows 10 requests per minute. It answers 404 to every well-formed request while the handoff is disabled, so a store that never enabled it does not show the surface.
- The revoke response is `{ userId, sessionsRevoked, suspended, suspensionRefused }`. Revocation never suspends the store owner (`suspensionRefused: "store_owner"`).

### Token contract

HS256 tokens use the derived `IDENTITY_HANDOFF_SECRET`. With a `jwksUrl` set, the Worker instead accepts RS256, PS256, ES256 and EdDSA tokens verified against that JWKS, and rejects HS256.

| Claim | Required | Meaning |
|-------|----------|---------|
| `iss`, `aud` | yes | Must equal the configured issuer and audience. |
| `iat`, `exp` | yes | `exp - iat` must be 1 to 120 seconds. The Worker allows 30 seconds of clock skew. |
| `jti` | yes | At least 8 characters. Single use. |
| `purpose` | yes | `dashboard-handoff` to sign in, `dashboard-revoke` to revoke. |
| `email` | yes | The administrator's address. If `email_verified` is present, it must be `true`. |
| `role` | sign-in | `owner` grants store-owner authority. Any other value must equal an existing dashboard role name. |
| `sub` | no | Stored as the account id of a new administrator and in the audit row. |
| `name` | no | Display name for a new administrator. |
| `suspend` | revoke | `true` also suspends the account. |

The audit row keyed by the hash of `purpose` and `jti` is the replay guard. A sign-in token cannot be replayed against the revoke endpoint, and the reverse.

To mint a token:

```bash
pnpm auth:handoff-token \
  --issuer https://control-plane.example --audience scalius:store-1 \
  --email operator@example.com --role owner \
  --dashboard-url https://shop.example.com/dashboard --from-env
```

The command prints the token, then the URL to open (for `--mode revoke`, the revoke endpoint: POST the token in the body). Other options: `--mode handoff|revoke`, `--suspend` (revoke only), `--name`, `--subject`, `--lifetime <seconds>` (default 60, maximum 120), `--stdin`, `--json`. It signs HS256 only.

### What a handoff does

1. The Worker verifies the token and claims the `jti` by inserting the audit row. A replay loses on the unique hash.
2. The Worker maps the role: `owner` makes a super administrator, and any other value must match a role in this store.
3. The Worker upserts the administrator by e-mail. A new administrator gets a user, an account link with provider `identity-handoff` and the role. For an existing administrator the token's role replaces their authority and the forced password change and 2FA enrollment flags clear. A suspended administrator is rejected.
4. The Worker creates a Better Auth session that counts as two-factor verified and redirects into the dashboard.

The table `admin_identity_handoff_events` records every verified token on its first use, with its outcome, client IP, user agent and token expiry. Failed tokens leave no row. The `identity_handoff_audit_prune` sweep deletes rows 90 days after the token expired.

## 3. Compatibility discovery

`GET /api/v1/meta` answers before a control plane commits to anything, also while `SCALIUS_SECRET` is missing and during a migration freeze. It reads no merchant data and sends `Cache-Control: no-store`. The response is `{ success, data }`, and `data` has these fields:

| Field | Meaning |
|-------|---------|
| `platform` | `{ name: "scalius-commerce", version }`, the API release. |
| `api` | `{ current, supportedMajors, basePath, openapi }`. |
| `database.provider` | `d1`, `turso`, `postgres`, or `null` when the provider configuration is incomplete. |
| `database.schema` | `expected` and `applied` (`{ version, name }` of the newest migration the build requires, and of the highest row in the store's `scalius_schema_migrations` ledger or `null`), `status` and `detail` (a short error text, only when `unavailable`). |
| `automation` | `setupTokenRequired`, `identityHandoffEnabled`, `localLoginDisabled`, `dashboardBasePath` (`""` at a host root), `frontProxySignature` (`"v1"`). |

`status` is `current`, `behind` (migrations are pending; also an empty ledger), `ahead` (the database is newer than this build), `diverged` (a shared revision differs from the release manifest by name or content hash; never resolve this by applying more migrations) or `unavailable`.

## 4. Dashboard under a path prefix

A store can serve the dashboard from a path on another host, such as the storefront host. Set the Platform setting `dashboardUrl` to an origin plus a lowercase path prefix, for example `https://shop.example.com/dashboard`. A bare origin stays the default.

- The prefix has at most 4 segments of lowercase letters, digits and single hyphens, with no query and no fragment.
- The prefix is a runtime value, so one build serves any prefix. The API Worker (`scalius-api`) serves the dashboard from its `ASSETS` binding and writes the prefix into the SPA shell (a `<meta name="scalius-dashboard-base-path">` tag and every root-relative `src` and `href`). The dashboard applies it to its router, API calls, Better Auth routes (and the session cookie `Path`), service-worker registration and full-page redirects.
- The front proxy must route `<prefix>/*` on that host to the API Worker, which serves `<prefix>/api/v1/*` as the normal API.
- Once `dashboardUrl` is set, only its host serves the dashboard. On that host, a request outside `/api/v1` and outside the prefix gets a 308 redirect to the prefixed path (GET and HEAD) or a 404 (other methods). Other hosts answer 404 outside `/api/v1`, except on loopback (`pnpm dev`).
- `vite dev` ignores the prefix. Set it on the deployment.

On a shared host, the storefront reserves the first prefix segment: the pages API refuses a CMS page with that slug, and a visitor who requests it gets a 302 redirect to the dashboard. The reservation holds only while the dashboard and the storefront share an origin, or while the storefront origin is unknown.

## 5. Trusted front-proxy headers

Behind a routing Worker or reverse proxy, every Worker sees the proxy's host and address. Both Workers honor `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For` at their entry point only with a valid signature, so an unsigned or stale header cannot move a canonical URL, pass a cookie-origin check or change a rate-limit identity.

```text
X-Scalius-Proxy-Signature: v1,t=<unix seconds>,s=<base64url HMAC-SHA256>
```

The HMAC key is the derived `FRONT_PROXY_SECRET`. The signed text is these six lines, joined by newlines, with no trailing newline:

```text
v1
<unix seconds>
<proto>           http or https
<host>            public host[:port], lowercase
<pathname>        the request path as forwarded, no query string
<client ip>       first address in X-Forwarded-For, or empty
```

- The Worker rejects a timestamp more than 300 seconds from its own clock, an unknown proto, an invalid host, or a signature that does not match.
- On success, the Worker rewrites the request URL to the forwarded proto and host, and sets `cf-connecting-ip` to the forwarded client address when that is a valid IP. It removes the signature header before the request reaches any route.

## 6. Remote migrations without Wrangler

A control plane that applies migrations over the D1 HTTP API must reproduce what `wrangler d1 migrations apply` does, including the `d1_migrations` ledger rows. A later Wrangler run then finds nothing to apply.

```bash
pnpm --filter @scalius/database migration-plan
```

The plan is JSON (contract `scalius-d1-migration-plan/v1`; `--out <file>` writes it to a file). For each migration file it lists the statements to run and the exact `d1_migrations` insert to append, and it surfaces the release ledger `scalius_schema_migrations`. Compare the plan with the schema block of `GET /api/v1/meta` to decide whether anything needs applying. [packages/database/README.md](../packages/database/README.md) documents the plan format and the rules for applying it.

## 7. Headless demo-store export

A control plane can give every new store the same starting catalog without driving the admin API. Export mode turns a SQLite database that holds the demo store into a portable seed bundle.

```bash
pnpm demo:store --export ./bundle --source-db ./store.sqlite \
  --media-source-dir ./objects
```

Export mode needs no admin origin, credential or session. It opens the source file read-only and opens no network connection. [scripts/demo-store/README.md](../scripts/demo-store/README.md) documents the options, the bundle layout and the manifest.

- A bundle (`bundle.json`, `seed.sql`, `media-manifest.json` and optional media objects) is byte-identical for two exports of the same database. `bundle.json` records the contract `scalius-demo-store-seed/v1`, the schema revision and the sha256 of the other files. Verify a transfer against these digests.
- The export reads 16 catalog tables and no others, so no order, customer, admin, session, settings or credential row reaches a bundle.
- The export refuses instead of repairing, and every refusal names the rows in the way: a source at another schema revision, reserved stock or order lines on the exported catalog, a foreign key that points outside the export, or a bad media object key or file.
- To load a bundle, run `seed.sql` against a freshly migrated, empty catalog at the same schema revision, with `PRAGMA foreign_keys = ON`. It is one transaction, so a load over existing rows aborts and rolls back.

## Deployment confirmation

`pnpm run deploy` (and the `deploy:api` / `deploy:storefront` variants) confirm every remote-mutating run before its first remote command — D1 migrations and Worker deploys included. One confirmation covers the whole run: migrations, deploys and post-deploy verification.

- Interactive terminals: the script prints an operation summary (target, database provider and D1 id, plan) and requires the operator to type `deploy` exactly. Any other, empty or cancelled input aborts with a non-zero exit before any Wrangler command runs.
- Non-interactive runs (CI, pipes, scripts): without `--yes` the script refuses before any remote command with an actionable error. Pass `--yes` to approve automatically:

```bash
# Interactive: prints a summary, then requires typing "deploy"
pnpm run deploy

# Automated: --yes approves without a prompt
pnpm run deploy --only storefront --yes
```

- Never prompted: `--dry-run` and `--migrate-only --local` change nothing remotely and never ask.
- `--health-only` is a remote-mutating mode, not a read-only check: it applies migrations and deploys, and only lightens the post-deploy verification. It requires confirmation like any remote mode.
- `--bootstrap` keeps its preflight assertions first; confirmation runs after preflight and before the first remote command. Setup-key reporting is unchanged.
- Argument and combination guards reject invalid combinations before confirmation and before any remote command.
- A refused or cancelled run performs zero remote Wrangler calls, including remote reads such as the pending-migrations list.
- `SCALIUS_DEPLOY_CONFIRM_TTY=1` is a test-only hatch that forces the interactive prompt where no real terminal exists. It can only turn a non-interactive refusal into a prompt — it never bypasses the exact `deploy` match — and fails closed on empty input.

Scripted deployments that call `pnpm run deploy` non-interactively must pass `--yes`; this is an intentional safety change.

## Verification

After a deploy, check the live store. `pnpm release:check` does not read these two endpoints.

```bash
curl -s https://api.example.com/api/v1/meta | jq .
curl -s https://api.example.com/api/v1/platform | jq .
```
