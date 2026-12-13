# SQL design and reporting

The source of truth is `db/migrations/001_schema.sql` and the visible queries in `src/repositories/` and transactional `src/services/`.

## Schema choices

- Users hold identity and role; unique lowercased email prevents duplicate normalized accounts.
- Categories/products are separate entities; one category can contain many products.
- Orders hold customer, lifecycle and bounded historical status events; order_items resolve the many-to-many relationship to products.
- Line prices and names are historical snapshots. Changing a product does not rewrite financial history.
- Product stock is a cached balance for fast locking. Inventory movements explain each API change. Database operators must not edit stock without a matching audited adjustment.
- Refresh tokens are normalized into one row per issue, with only a unique digest and family identifier; user rows never hold raw bearer credentials.
- No hard-delete API is exposed for products/categories/users/orders. Historical foreign keys remain intact.

The service enforces total = SUM(line quantity × line snapshot price) inside a transaction. SQL CHECK constraints enforce local numeric bounds, lifecycle membership and movement signs; they cannot enforce the entire state machine or cross-row totals. Only trusted operators may directly write tables. `schema_migrations` is infrastructure metadata, not an eighth domain entity.

## Index decisions

| Index                                                      | Purpose / tradeoff                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------ |
| users(email), categories(name) unique                      | Identity/name lookup and conflict prevention                 |
| products(category_id)                                      | Category filtering and FK access                             |
| products(price_cents,id) WHERE active=1                    | Active-price browsing; JOIN still checks category visibility |
| orders(user_id,created_at DESC,id)                         | Customer-scoped history and page order                       |
| orders(status,created_at,id)                               | Creation-based status reports                                |
| order_items(order_id,product_id) unique                    | One product per order; item retrieval by order               |
| order_items(product_id)                                    | Product sales aggregation and FK checks                      |
| inventory(order_id,product_id,reason) filtered unique      | At most one sale/restoration per product and order           |
| inventory(product_id,created_at DESC), actor_id            | Product audit and actor FK operations                        |
| refresh(token_hash) unique, family_id, user_id, expires_at | Lookup, replay revocation, FK and expiry maintenance         |

Foreign keys do not automatically index referencing columns in SQL Server. Indexes consume storage and add work to stock/orders/token writes. The database may appropriately choose sequential scans on this small seed. A leading-wildcard LIKE search does not benefit much from an ordinary B-tree; use a measured SQL Server full-text search for a larger catalog. Extra name/date sort indexes are deferred until workload evidence warrants them.

## Important parameterized queries

```sql
-- Order-level revenue avoids multiplying totals by line items.
SELECT CONVERT(varchar(40), COALESCE(SUM(CAST(total_cents AS decimal(38,0))),0)) AS revenue_cents,
       COUNT(*) AS delivered_orders
FROM orders
WHERE status='DELIVERED'
  AND (@from IS NULL OR delivered_at >= @from)
  AND (@to IS NULL OR delivered_at < @to);

-- A CTE aggregates units before the window function calculates tied ranks.
WITH sales AS (
  SELECT product_id, SUM(quantity) AS units
  FROM order_items i JOIN orders o ON o.id=i.order_id
  WHERE o.status='DELIVERED'
  GROUP BY product_id
)
SELECT product_id, units, DENSE_RANK() OVER (ORDER BY units DESC) AS sales_rank
FROM sales;
```

`customer-history` counts every status by creation date but sums delivered totals by delivery date; `revenue_cents` is restricted to the range if dates are supplied. `lifetime_revenue_cents` is a deprecated alias. Product reports use current product names as labels, snapshot prices for money, and include delivered sales of subsequently deactivated products. Order item responses keep historical names.

Monthly sales groups UTC `datetime2` values by `DATETRUNC(month, delivered_at)`, then applies `LAG(revenue_cents)` to calculate a meaningful change between active months. Empty months are absent. Order counts group all states; low stock joins active products/categories and applies a numeric threshold.

Values are always parameters. Identifiers such as sort columns cannot be SQL parameters, so catalog sorting uses a fixed server map after Zod enum validation. Report names map to a fixed SQL object. No arbitrary SQL fragments come from requests.

## Locking and execution

Order creation makes point reads with `UPDLOCK` on products in ascending UUID text order. Each update lock is held until transaction completion. Cancellation locks its order first and updates products in the same order. A filtered unique movement index applies to rows with an order ID so repeated inventory adjustments remain valid. The integration tests exercise simultaneous orders and cancellations and inject a late SQL failure to check rollback.

Run `npm run explain` for estimated plans for revenue, top products and customer history. The script uses `SHOWPLAN_XML` and requires the corresponding database permission. Use representative data and workload when evaluating index changes.

## Forward migration 002

`orders(delivered_at,id) WHERE status='DELIVERED'` supports delivery-range queries; the older status/creation index remains useful for order-count activity. Delivery timestamps are recovered from valid history or explicitly estimated from updated_at. See README for rollout locks and historical caveats.

`orders(user_id,idempotency_key)` is unique for non-null keys. Keys and canonical request hashes are paired by CHECK constraints. The service acquires a transaction-owned `sp_getapplock` lock scoped to the user and key before looking up the order and before product locks. It uses the same transaction client for lookup, writes and replay. The unique index enforces identity even if another writer skips the lock (that writer may receive a uniqueness error). Keys are not expired.

## Inventory and order writes

Migration 003 adds nullable opening stock and private adjustment receipts. The per-actor filtered unique index enforces retry identity. The signed movement sum uses bigint before addition. A left join retains products without movements. Only the sum defaults to zero. Unknown openings propagate through expected stock and variance.

The database wrapper exposes the first result set as `rows` and the driver counts per statement as `rowsAffected`. An UPDATE without OUTPUT can affect a row and return none. Order creation captures the inserted header and line snapshots through OUTPUT, then returns only after commit. Each sorted line still acquires an update lock in a point read. The subsequent stock update, line insert and movement insert share one parameterized batch per line. The unkeyed path takes 2N + 1 calls inside the transaction for N lines. TVPs or OPENJSON could reduce round trips further but require separate evaluation of lock ordering, failure behavior and plan quality.
