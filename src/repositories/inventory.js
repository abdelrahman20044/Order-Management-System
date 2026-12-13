import { pool } from '../db.js';
import { utcDateTime } from '../time.js';
import { requireFound } from '../errors.js';

function pageResult(rows, { page, limit }) {
  return { data: rows.slice(0, limit), page, limit, has_more: rows.length > limit };
}

export async function movements(id, q) {
  requireFound((await pool.query('SELECT id FROM products WHERE id=@p1', [id])).rows[0]);
  const { rows } = await pool.query(
    `
    SELECT id, product_id, order_id, actor_id, quantity, reason,
           CONCAT(CONVERT(varchar(27),created_at,126),'Z') AS created_at
    FROM inventory_movements
    WHERE product_id=@p1
      AND (@p2 IS NULL OR reason=@p2)
      AND (@p3 IS NULL OR actor_id=@p3)
      AND (@p4 IS NULL OR order_id=@p4)
      AND (@p5 IS NULL OR created_at>=@p5)
      AND (@p6 IS NULL OR created_at<@p6)
    ORDER BY inventory_movements.created_at DESC, id
    OFFSET @p7 ROWS FETCH NEXT @p8 ROWS ONLY`,
    [
      id,
      q.reason ?? null,
      q.actor_id ?? null,
      q.order_id ?? null,
      utcDateTime(q.from),
      utcDateTime(q.to),
      (q.page - 1) * q.limit,
      q.limit + 1,
    ],
  );
  return pageResult(rows, q);
}

export async function balances(db, q) {
  const { rows } = await db.query(
    `
    WITH balances AS (
      SELECT p.id AS product_id, p.name, p.active, p.stock, p.opening_stock,
             COUNT(m.id) AS movement_count,
             COALESCE(SUM(CONVERT(bigint,m.quantity)),0) AS net
      FROM products AS p
      LEFT JOIN inventory_movements AS m ON m.product_id=p.id
      WHERE (@p1 IS NULL OR p.id=@p1) AND (@p2 IS NULL OR p.active=@p2)
      GROUP BY p.id,p.name,p.active,p.stock,p.opening_stock
    ), checked AS (
      SELECT *, opening_stock+net AS expected_stock,
        CASE WHEN opening_stock IS NULL THEN 'UNKNOWN'
             WHEN opening_stock+net=stock THEN 'MATCH' ELSE 'MISMATCH' END AS status
      FROM balances
    )
    SELECT product_id,name,active,stock,opening_stock,movement_count,status,
           CONVERT(varchar(21),net) AS net_quantity,
           CONVERT(varchar(21),expected_stock) AS expected_stock,
           CONVERT(varchar(21),stock-expected_stock) AS difference
    FROM checked
    WHERE @p3 IS NULL OR status=@p3
    ORDER BY product_id
    OFFSET @p4 ROWS FETCH NEXT @p5 ROWS ONLY`,
    [
      q.product_id ?? null,
      q.active === undefined ? null : q.active === 'true',
      q.status ?? null,
      (q.page - 1) * q.limit,
      q.limit + 1,
    ],
  );
  return pageResult(rows, q);
}
