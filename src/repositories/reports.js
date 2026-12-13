import { utcDateTime } from '../time.js';
import { pool } from '../db.js';

const dateRange = (column, from = '@p1', to = '@p2') =>
  `(${from} IS NULL OR ${column} >= ${from}) AND (${to} IS NULL OR ${column} < ${to})`;

export const reportSql = {
  revenue: `
    SELECT CONVERT(varchar(40), COALESCE(SUM(CAST(total_cents AS decimal(38,0))), 0)) AS revenue_cents,
           COUNT(*) AS delivered_orders
    FROM orders
    WHERE status='DELIVERED' AND ${dateRange('delivered_at')}`,

  top_products: `
    WITH sales AS (
      SELECT p.id, p.name, SUM(i.quantity) AS units,
             SUM(CAST(i.quantity AS decimal(38,0)) * i.unit_price_cents) AS revenue
      FROM order_items i
      JOIN orders o ON o.id=i.order_id
      JOIN products p ON p.id=i.product_id
      WHERE o.status='DELIVERED' AND ${dateRange('o.delivered_at')}
      GROUP BY p.id, p.name
    )
    SELECT TOP (@p3) id, name, units, CONVERT(varchar(40), revenue) AS revenue_cents,
           CONVERT(varchar(20), DENSE_RANK() OVER (ORDER BY units DESC)) AS sales_rank
    FROM sales
    ORDER BY units DESC, id`,

  order_counts: `
    SELECT status, COUNT(*) AS count
    FROM orders
    WHERE ${dateRange('created_at')}
    GROUP BY status
    ORDER BY status`,

  monthly_sales: `
    WITH monthly AS (
      SELECT DATETRUNC(month, delivered_at) AS month,
             SUM(CAST(total_cents AS decimal(38,0))) AS revenue_cents,
             COUNT(*) AS orders
      FROM orders
      WHERE status='DELIVERED' AND ${dateRange('delivered_at')}
      GROUP BY DATETRUNC(month, delivered_at)
    )
    SELECT month, CONVERT(varchar(40), revenue_cents) AS revenue_cents, orders,
           CONVERT(varchar(40), revenue_cents - LAG(revenue_cents) OVER (ORDER BY month))
             AS change_from_previous_active_month_cents
    FROM monthly
    ORDER BY month`,

  low_stock: `
    SELECT TOP (@p2) p.id, p.name, p.stock, c.name AS category_name
    FROM products p
    JOIN categories c ON c.id=p.category_id
    WHERE p.active=1 AND c.active=1 AND p.stock <= @p1
    ORDER BY p.stock, p.id`,

  // Keep dates inside each aggregate so customers with no matches remain visible.
  customer_history: `
    WITH activity AS (
      SELECT u.id, u.name,
             COUNT(CASE WHEN ${dateRange('o.created_at')} THEN o.id END) AS order_count,
             COALESCE(SUM(CASE WHEN o.status='DELIVERED' AND ${dateRange('o.delivered_at')}
                               THEN CAST(o.total_cents AS decimal(38,0)) END), 0) AS revenue,
             MAX(CASE WHEN ${dateRange('o.created_at')} THEN o.created_at END) AS last_order_at
      FROM users u
      LEFT JOIN orders o ON o.user_id=u.id
      WHERE u.role='customer'
      GROUP BY u.id, u.name
    )
    SELECT TOP (@p3) id, name, order_count,
           CONVERT(varchar(40), revenue) AS lifetime_revenue_cents,
           CONVERT(varchar(40), revenue) AS revenue_cents, last_order_at
    FROM activity
    ORDER BY revenue DESC, id`,
};

export async function report(name, q) {
  if (name === 'low_stock') return (await pool.query(reportSql[name], [q.threshold, q.limit])).rows;
  const parameters = [utcDateTime(q.from), utcDateTime(q.to)];
  if (['top_products', 'customer_history'].includes(name)) parameters.push(q.limit);
  return (await pool.query(reportSql[name], parameters)).rows;
}

export async function customerOrders(id, q) {
  return (
    await pool.query(
      `SELECT id,status,CONVERT(varchar(20),total_cents) AS total_cents,created_at FROM orders
       WHERE user_id=@p1 AND (@p2 IS NULL OR status=@p2) AND ${dateRange('created_at', '@p3', '@p4')}
       ORDER BY created_at DESC,id OFFSET @p6 ROWS FETCH NEXT @p5 ROWS ONLY`,
      [
        id,
        q.status ?? null,
        utcDateTime(q.from),
        utcDateTime(q.to),
        q.limit,
        (q.page - 1) * q.limit,
      ],
    )
  ).rows;
}
