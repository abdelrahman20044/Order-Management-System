# Order Management System

A REST API for a single store. Customers browse the catalog, place orders and cancel eligible purchases. Administrators manage stock, advance orders through delivery, reconcile inventory and report delivered sales.

An order reserves stock immediately. Every sale, cancellation and adjustment records a signed movement in the same SQL Server transaction. Prices and product names are captured at purchase time. Monetary values use integer cents in one currency (USD). The system does not process payments.

**Stack** · Node.js 22, Express 5, Microsoft SQL Server 2022, node-mssql, Zod, bcrypt, JWT, Pino, Jest, Supertest, Docker Compose and GitHub Actions.

[OpenAPI specification](docs/openapi.json) · [SQL design](docs/SQL.md) · [Integration tests](tests/api.test.js)

## Architecture

```text
src/routes.js            routing, validation and access control
src/controllers/        HTTP responses and refresh cookies
src/services/           business rules, transactions, authentication
src/repositories/       parameterized SQL and read models
src/middleware/         authentication and role checks
src/validation.js       strict Zod request contracts
src/db.js               connection pool and transaction boundary
src/app.js              middleware, logging and central error handler
src/server.js           readiness check and graceful shutdown
```

Routes validate requests and enforce access rules. Controllers handle HTTP and cookies. Simple catalog operations call repositories directly. Services own transaction boundaries for orders, inventory and token rotation. Parameterized T-SQL runs through a shared connection pool. Each transaction uses one checked-out connection.

## Database

```mermaid
erDiagram
 users ||--o{ orders : places
 users ||--o{ refresh_tokens : authenticates
 users ||--o{ inventory_movements : performs
 categories ||--o{ products : groups
 products ||--o{ order_items : purchased
 orders ||--|{ order_items : contains
 products ||--o{ inventory_movements : changes
 orders o|--o{ inventory_movements : explains
```

[Migration 001](db/migrations/001_schema.sql) defines the seven application tables. Product and category deletion deactivates records so foreign keys and order history remain intact. The order stores a short JSON history of its state transitions. [Migration 002](db/migrations/002_delivery_and_idempotency.sql) adds delivery dates and order retry keys. [Migration 003](db/migrations/003_inventory_ledger.sql) adds nullable opening stock and adjustment receipts. The migration runner tracks applied filenames in `schema_migrations`.

## Run locally

Use Microsoft SQL Server 2022 and a current Node.js 22 release. The application declares Node.js 22.13+ for runtime use. Development and CI need **22.19.0 or newer** because the locked OpenAPI parsers require it. Start SQL Server first and set connection variables in `.env`.

1. Copy `.env.example` to `.env`. Set your database credentials and a strong, random `JWT_SECRET`.
2. Run `npm ci`.
3. Run `npm run db:init` if the database does not exist and your operator login can create it. You can also provision the database separately.
4. Run `npm run migrate` using a login with schema change permission.
5. Optionally run `npm run seed` for local sample data.
6. Switch to a restricted login and run `npm run dev` or `npm start`. Check `GET /health` for connectivity, required migration records, critical unique indexes and core table/column access. Startup performs the same checks.

The development seed creates `admin@example.com`, `maya@example.com` and `omar@example.com`, all using your `SEED_PASSWORD`. A single transaction creates the users, catalog, stock movements and four sample orders through the normal order services. Subsequent runs skip a database with users. The seed is disabled in production.

Migrations run in filename order and record completion in the same transaction. A transaction-owned application lock serializes concurrent migrators. Apply new migrations before starting the API. Keep backups and use new forward migrations for follow-up schema changes.

### Docker Compose

Copy `.env.example` to `.env`. Set distinct `DB_PASSWORD`, `DB_APP_PASSWORD` and `JWT_SECRET` values in `.env`. Compose uses SQL Server 2022 Developer Edition for local development. It waits on a SQL health check, creates and migrates the configured database, then starts the API.

```sh
docker compose up -d --build --wait --wait-timeout 180
docker compose ps -a
# Optional sample data, after setting SEED_PASSWORD in .env
docker compose run --rm --no-deps -e SEED_PASSWORD api npm run seed
docker compose down
```

While the services are running, check `GET http://localhost:3000/health` and `GET http://localhost:3000/api/products`. `docker compose down` retains the database volume.

Compose runs `npm run db:grant` after migration on its dedicated local SQL instance. It creates the `orders_app` login if missing and grants only the reads, inserts and updates used by the API. It does not reset an existing password or remove existing grants. With a persistent volume, rotate credentials separately. Keep provisioning credentials out of the runtime environment. For a local Node process, switch to the runtime credentials after provisioning.

Compose binds the API and SQL Server to loopback, uses the local self-signed database certificate and persists data in the `sqldata` volume. For a hosted deployment, configure a trusted SQL Server certificate and use a restricted application login with separate provisioning and migration credentials. The API container runs as `node`. Production refresh cookies require HTTPS. Configure proxy trust for your actual deployment before relying on client IP rate limiting behind a reverse proxy.

### Environment variables

| Variable                      | Purpose                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `DB_HOST`                     | SQL Server hostname. Default `localhost`.                                            |
| `DB_PORT`                     | SQL Server port. Default `1433`.                                                     |
| `DB_NAME`                     | Database name. Default `orders`.                                                     |
| `DB_USER`                     | SQL Server login. Compose provisions with `sa` and runs the API as `orders_app`.     |
| `DB_APP_PASSWORD`             | Separate Compose runtime password. Use 16–128 characters meeting SQL Server policy.  |
| `DB_PASSWORD`                 | SQL Server login password. Use a strong unique value.                                |
| `DB_TRUST_SERVER_CERTIFICATE` | Defaults to `false`. Set `true` only for local self-signed certificates.             |
| `JWT_SECRET`                  | At least 32 characters of cryptographically random material.                         |
| `NODE_ENV`                    | development, test or production. Defaults to development.                            |
| `PORT`                        | API port for host-side commands. Default `3000`.                                     |
| `CORS_ORIGINS`                | Comma-separated browser origins. Default `http://localhost:3000`.                    |
| `LOG_LEVEL`                   | Pino level. Default info.                                                            |
| `SEED_PASSWORD`               | Development seed password, at least 12 UTF-16 code units and at most 72 UTF-8 bytes. |

## API reference

All API routes start with `/api`. Use `Authorization: Bearer <accessToken>` for protected routes. Strict schemas reject unknown request fields. UUIDs are required for IDs. Update routes use full-resource `PUT`, not partial `PATCH`, except order status. All timestamps are ISO 8601 instants with timezone. For product and category updates, omitting `active` preserves the current state. Public detail requests for deactivated categories return 404. Date ranges are **from inclusive, to exclusive**, using the event dates documented below.

| Method       | Path                                | Access            | Purpose                                                      |
| ------------ | ----------------------------------- | ----------------- | ------------------------------------------------------------ |
| POST         | `/auth/register`                    | Public, limited   | name, email, password; always customer                       |
| POST         | `/auth/login`                       | Public, limited   | email, password → access JWT and HttpOnly refresh cookie     |
| POST         | `/auth/refresh`                     | Cookie, limited   | Rotate refresh token                                         |
| POST         | `/auth/logout`                      | Cookie, limited   | Revoke refresh family, clear cookie                          |
| GET          | `/auth/me`                          | Signed in         | Current public user                                          |
| GET          | `/categories`, `/categories/:id`    | Public            | List and view active categories                              |
| POST         | `/categories`                       | Admin             | name, optional active                                        |
| PUT / DELETE | `/categories/:id`                   | Admin             | Full update / deactivate                                     |
| GET          | `/products`                         | Public            | Search, filter, paginate and sort active catalog             |
| GET          | `/products/:id`                     | Public            | Active product with category JOIN                            |
| POST         | `/products`                         | Admin             | category_id, name, description, price_cents, optional active |
| PUT / DELETE | `/products/:id`                     | Admin             | Full update / deactivate                                     |
| POST         | `/products/:id/inventory`           | Admin             | Signed nonzero integer quantity adjustment                   |
| POST         | `/orders`                           | Signed in         | items: product_id, quantity (1–100)                          |
| GET          | `/orders`                           | Owner / admin     | Paginated order list; admins see all                         |
| GET          | `/orders/:id`                       | Owner / admin     | Order with price/name snapshots                              |
| GET          | `/orders/:id/history`               | Owner / admin     | Status, timestamp, actor audit entries                       |
| POST         | `/orders/:id/cancel`                | Owner / admin     | Cancel pending or confirmed order                            |
| PATCH        | `/orders/:id/status`                | Admin             | status; enforce allowed transition                           |
| GET          | `/products/:id/inventory/movements` | Admin             | Movement ledger                                              |
| GET          | `/reports/inventory-reconciliation` | Admin             | Compare stored and expected stock                            |
| GET          | `/reports/revenue`                  | Admin             | Delivered revenue and order count                            |
| GET          | `/reports/top-products`             | Admin             | Delivered units, revenue and dense rank                      |
| GET          | `/reports/order-counts`             | Admin             | Counts grouped by status                                     |
| GET          | `/reports/monthly-sales`            | Admin             | UTC months and prior active month's difference               |
| GET          | `/reports/low-stock`                | Admin             | Active products at/below threshold                           |
| GET          | `/reports/customer-history`         | Admin             | Customers including zero-purchase customers, totals          |
| GET          | `/reports/customers/:id/orders`     | Admin             | Paginated purchase history                                   |
| GET          | `/health`                           | Public, no prefix | Database readiness; 503 on failure                           |

Catalog queries: `q`, `category_id`, `available=true|false`, `sort=name|price_cents|created_at`, `direction=asc|desc`, `page`, `limit`. Defaults: page 1, limit 20, created_at descending. Orders: `status`, `from`, `to`, `page`, `limit`.

Sales and order-count reports accept `from` and `to`. Only top products and customer history also accept `limit` (default 10). Low-stock accepts only `threshold` and `limit` (both default 10). Unsupported filters return 400. Timestamps need a timezone and at most seven fractional digits. The inclusive start must precede the exclusive end in UTC. Customer order history accepts the same status, date and pagination filters as order lists. Maximum limit is 100. Search treats `%` and `_` as SQL wildcard characters; values remain parameterized.

Import [openapi.json](docs/openapi.json) into Postman or Swagger Editor for exploration, including request schemas and authentication. Errors use `{ "error": { "code", "message", "requestId", "details"? } }`. Typical statuses: 201 creation, 200 read/update, 204 logout, 400 validation, 401 authentication, 403 forbidden, 404 missing/other owner's order, 409 stock/state/uniqueness conflict, 429 auth rate limit, 500 unexpected failure. Never return internal SQL errors or password hashes. Every response has `X-Request-ID`; structured logs redact auth and cookie headers and never log request bodies.

### Example authentication and order

```http
POST /api/auth/login
Content-Type: application/json

{"email":"maya@example.com","password":"your-development-seed-password"}
```

```json
{
  "user": {
    "id": "<uuid>",
    "name": "Maya Hassan",
    "email": "maya@example.com",
    "role": "customer"
  },
  "accessToken": "<jwt>",
  "tokenType": "Bearer",
  "expiresIn": 900
}
```

Retain the `Set-Cookie` value in the API client's cookie jar. Send it to `POST /api/auth/refresh` to obtain a fresh access token and rotated cookie. Refresh tokens are never in response JSON.

```http
POST /api/orders
Authorization: Bearer <jwt>
Content-Type: application/json

{"items":[{"product_id":"<uuid-from-product-list>","quantity":2}]}
```

```json
{
  "id": "<order-uuid>",
  "user_id": "<customer-uuid>",
  "status": "PENDING",
  "total_cents": "5000",
  "history": [{ "status": "PENDING", "at": "2026-11-06T12:00:00Z", "actor_id": "<customer-uuid>" }],
  "created_at": "2026-11-06T12:00:00Z",
  "updated_at": "2026-11-06T12:00:00Z",
  "delivered_at": null,
  "delivered_at_estimated": false,
  "items": [
    {
      "product_id": "<uuid>",
      "product_name": "Wireless Mouse",
      "quantity": 2,
      "unit_price_cents": 2500
    }
  ]
}
```

`bigint` money totals and report aggregates are decimal **strings**, preserving SQL Server precision; per-product integer prices are JSON numbers. Paginated catalog/order responses use `{data,total,page,limit}`. Sales and customer reports return arrays.

## Authentication design

bcrypt cost 12; passwords are at least 12 UTF-16 code units and at most 72 UTF-8 bytes to avoid bcrypt truncation. Emails normalize to lowercase. Registration cannot set a role. Seed creates the development admin; real admin provisioning must be an operator-controlled workflow, never public registration.

Access JWTs expire in 15 minutes and validate algorithm, issuer, audience and signature. Roles come from the current database user, not stale JWT claims. Refresh tokens are 48 random bytes, stored only as SHA-256 hashes, and expire after seven days; rotation extends that window. Cookies are HttpOnly, SameSite=Strict and Secure in production. Authentication routes reject supplied browser origins outside the configured list. Access JWTs should stay in client memory; same-origin browsers should use credentials for cookies. No token in URLs or logs.

Rotation and logout acquire the same transaction-owned lock for the refresh family. Rotation re-reads the token after acquiring the lock. Reusing a revoked token revokes the entire family **and commits that revocation before returning 401**. Clients must serialize refresh requests; concurrent refresh or retrying a consumed token intentionally invalidates the family. Logout revokes the family; existing access JWTs remain valid for at most 15 minutes. Add a denylist if immediate JWT revocation becomes a requirement.

Run `npm run tokens:cleanup` daily with an operator login. A family is deleted only when its latest expiry is over seven days old. This grace period retains replay evidence through the entire active session. Malformed refresh cookies return 401 and are cleared. A server failure leaves the cookie intact. This sample uses a per-process auth limiter (100 requests/15 min/IP); use shared storage for multiple API instances.

## Transactions and order lifecycle

```text
PENDING   → CONFIRMED or CANCELLED
CONFIRMED → SHIPPED or CANCELLED
SHIPPED   → DELIVERED
DELIVERED → terminal
CANCELLED → terminal
```

Order creation validates at most 100 distinct product lines, locks product rows in ascending UUID order, checks active product/category and available stock, computes cents on the server, creates order/items, deducts stock, records movements and commits. Every statement uses the same checked-out connection. Any failure rolls back every write. No client price, total or duplicate line is accepted. `READ COMMITTED` with update locks makes a competing buyer wait for the current stock value.

Cancellation takes an update lock on the order, checks owner and state, and restores product stock with conditional updates in the same UUID order used by order creation. It appends status history in the same transaction. Repeated/concurrent cancellation returns 409 after the first succeeds; a filtered unique index also prevents duplicate restoration movements. Stock adjustments lock products and record audit movements transactionally. There is a maximum stock of 1,000,000; if restocking leaves insufficient capacity to restore cancelled items, cancellation fails atomically and an admin must first adjust stock.

Order creation uses sequential point queries with `UPDLOCK` on products. An ordinary product update takes an exclusive lock and waits for the order transaction. Category visibility is checked during each product read. A category can still be deactivated after a purchase has read its active state. Stock transactions make no external service calls. Deadlocks are reduced by lock order; lock/statement timeouts still produce retryable server errors. Clients can safely retry order creation with the same Idempotency-Key and items (see below).

## Inventory accounting

`POST /api/products/:id/inventory` accepts a signed, nonzero `quantity`. Supply an optional `Idempotency-Key` using the order key syntax below. Each administrator has a separate adjustment namespace. The normalized product UUID and signed integer identify the payload. A transaction lock serializes identical keys. Migration 003 enforces unique actor/key pairs and stores the original product JSON with the movement. A retry returns that snapshot with 200 even after later edits. Changed payloads return 409. Failed transactions leave the key reusable. Unkeyed requests always apply independently. Receipts live as long as their movements.

Both inventory reads include inactive products and return `{data,page,limit,has_more}`. Defaults are page 1 and limit 20. Separate pages can drift during writes.

- `GET /api/products/:id/inventory/movements` filters by `actor_id`, `order_id`, `reason`, `from` and `to`. Sales are negative, cancellations positive, and adjustments signed. The display order is timestamp descending then UUID ascending. This gives stable ties without claiming commit order. Running balances are omitted.
- `GET /api/reports/inventory-reconciliation` filters by `product_id`, product `active` and `status` (MATCH, MISMATCH, UNKNOWN). The report uses every movement, including historical adjustments. Expected stock equals opening stock plus net quantity. Difference equals stored stock minus expected. Signed aggregate quantities are decimal strings. A shared products table lock keeps application stock writes from changing the result during the read.

API products open at zero. Seeded stock posts as an adjustment from zero. Empty ledgers have zero net movement. Pre-003 products retain a null opening and UNKNOWN status with null expected stock and difference, even when the numbers appear to agree. Establish an opening only from independent evidence of the balance before the first recorded movement.

## SQL reports and query plans

Examples: `/api/reports/revenue?from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z`, `/api/reports/top-products?limit=5`, `/api/reports/low-stock?threshold=10`.

See delivery dates below for report semantics. `npm run explain` requests estimated SQL Server plans through `SHOWPLAN_XML`. Run it with a login that has the database `SHOWPLAN` permission. See [SQL design and reports](docs/SQL.md).

## Tests and CI

Use a **separate disposable SQL Server database** with a name ending in `_test`. Test fixtures delete application rows. The migration test also creates and drops a uniquely named database on that instance, so the test login needs database creation and removal permissions. Point `DB_NAME` and the other connection variables at the test instance before running:

```sh
npm ci
npm run db:init
npm run migrate
npm run lint
npm run format:check
npm run docs:check
npm test
npm run test:coverage
npm audit --omit=dev
npm audit
```

The Jest suite uses real SQL Server connections. It covers authentication, role and ownership checks, catalog visibility, price snapshots, inventory contention, transactional rollback after a late failure, cancellation races, idempotency, reports and migration backfill. GitHub Actions also validates Compose, builds the API image, starts SQL Server, checks API readiness and exercises migration and seed re-runs.

CI sets `TEST_COMPOSE_API=true` to include two additional checks against the live Compose API and restricted login. Host tests otherwise use the in-process API. Gitleaks checks the current checkout and full Git history across branches and tags, including the PostgreSQL branch.

CI runs production and full dependency audits. The development overrides pin `glob` for Jest's reporters, configuration, runtime and coverage exclusion code, and `minimatch` for `test-exclude`. Recheck these pins when updating Jest and remove them once supported upstream versions pass both audits and the test suite.

### Reproducing the order benchmark

On a freshly seeded disposable `_test` database, run `npm run benchmark` before Jest. The script measures the unkeyed creation service inside a transaction, excluding begin and rollback. It discards each order, reports five warm samples per size and times five parallel buyers on distinct or shared stock. CI captures the actual product lookup plan and logical reads separately.

For N distinct products, the unkeyed path performs N ordered locking reads, one order insert and N write batches. Each batch updates stock, inserts the order line and records its movement. SQL Server's `OUTPUT` returns inserted snapshots directly, avoiding a final read that could deadlock competing transactions. This gives **3, 21 and 201 database calls** for 1, 10 and 100 products respectively. These counts exclude transaction control. Timings depend on runner load and network latency.

## Operational limits

- Reconciliation holds a shared products lock and can delay writers. Unknown legacy openings prevent a definitive variance. The report never changes stock.
- Separate pages and count queries can drift during writes. Catalog substring search uses case-insensitive `LIKE`.
- Authentication rate limits apply per process. Logout revokes refresh tokens. Issued access tokens may remain valid for up to 15 minutes.
- Database constraints protect individual rows. Use the API for changes because direct SQL can bypass cross-row accounting and lifecycle rules.
- Benchmarks use disposable synthetic data and exclude HTTP, authentication and commit time. They do not establish production throughput.

See [LEARNING_GUIDE.md](LEARNING_GUIDE.md) for interview explanations and tradeoffs.

## Delivery dates and historical compatibility

Migration `002_delivery_and_idempotency.sql` adds `delivered_at` and `delivered_at_estimated`. A successful SHIPPED → DELIVERED transaction records a database UTC timestamp; other states have no delivery timestamp. Sales reports (`revenue`, `top-products`, `monthly-sales`) filter delivery time. An order created in January and delivered in February counts toward February sales. Half-open `[from,to)` ranges remain unchanged.

Order lists, customer purchase lists and `order-counts` still measure **creation activity** using `created_at`. `customer-history` intentionally has two measures: `order_count`/`last_order_at` use creation dates, while `revenue_cents` uses delivery dates. The deprecated `lifetime_revenue_cents` response field remains as an alias with the same value. Customers with zero matching orders remain included. Low-stock remains a current snapshot. Monthly comparisons still compare active delivery months, without zero-filling gaps.

For existing delivered orders the migration takes the latest valid timezone-qualified DELIVERED history timestamp. Missing or malformed history falls back to `updated_at` and sets `delivered_at_estimated=true`; that is an explicit estimate, not recovered historical truth. Reports include these estimated deliveries so existing revenue is not dropped. Non-delivered rows stay null. Operators may reconcile estimates with trustworthy external records and clear the flag. Existing history is returned unchanged. Legacy entries may lack actors or have missing or malformed timestamps. New database constraints enforce delivery/state consistency and a filtered delivery-date index supports sales queries.

The SQL Server migrations prepare the destination schema and support backfilling existing rows from migration 001. They do not copy data across engines. For an existing installation, arrange a planned cutover and data export/import that preserves IDs, token hashes, order history and timestamps, then reconcile inventory and report totals before switching traffic.

## Order creation idempotency

Send `Idempotency-Key: <unique-key>` with `POST /api/orders`. The header is optional for compatibility; clients that need retry safety must supply it on the original request and every retry. Keys are case-sensitive, 1–128 ASCII letters/digits/`.`/`_`/`-`; use a fresh UUID for each intended purchase. Missing keys preserve independent-order behavior; invalid keys return 400.

The key is scoped to the authenticated user, so another customer's identical key cannot expose or reuse your order. The service hashes canonical validated items (sorted by normalized product UUID and quantity). Reordered items/UUID casing are equivalent; changing quantities or products with a used key returns **409 IDEMPOTENCY_CONFLICT**. Unknown fields and duplicate items remain invalid.

A transaction-owned SQL Server application lock (`sp_getapplock`) serializes same-user/key requests before product locks, across API instances. After acquiring it, the service checks the previous committed order, then either replays it or creates the order/stock movements in the same transaction. A unique `(user_id,idempotency_key)` filtered index enforces the same identity at the database layer. The key column uses a binary collation for case-sensitive comparisons. Failed transactions consume no key. A timeout can be retried with the same key; the committed order, if any, will be found.

First success and successful replays return **201**, the same order ID and original line prices. Replays return the order's **current state**, rather than an immutable cached HTTP response. A cancelled order stays cancelled on retry and stock is not deducted again; use a new key for a new purchase. Keys/hashes are internal and omitted from order responses. Keys are retained for the order's lifetime (no expiry or cleanup); do not put secrets or personal data in them. No additional table or dependency is needed.

## Previous PostgreSQL version

The [postgresql-version branch](https://github.com/abdelrahman20044/Order-Management-System/tree/postgresql-version) preserves the previous implementation, its setup instructions, and its verification records.
