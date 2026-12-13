import { utcDateTime } from '../time.js';
import { pool } from '../db.js';
import { requireFound, AppError } from '../errors.js';
export function authorize(order, user) {
  if (user.role !== 'admin' && order.user_id !== user.id)
    throw new AppError(404, 'Order not found', 'NOT_FOUND');
}
export function publicOrder({ idempotency_key: _key, request_hash: _hash, ...order }) {
  return { ...order, history: JSON.parse(order.history), total_cents: String(order.total_cents) };
}
export async function get(id, user, db = pool) {
  const order = requireFound(
    (await db.query('SELECT * FROM orders WHERE id=@p1', [id])).rows[0],
    'Order not found',
  );
  authorize(order, user);
  const items = (
    await db.query(
      'SELECT product_id,product_name,quantity,unit_price_cents FROM order_items WHERE order_id=@p1 ORDER BY CONVERT(char(36),product_id)',
      [id],
    )
  ).rows;
  return { ...publicOrder(order), items };
}
export async function list(q, user) {
  const values = [
    user.role === 'admin' ? null : user.id,
    q.status ?? null,
    utcDateTime(q.from),
    utcDateTime(q.to),
  ];
  const where =
    '(@p1 IS NULL OR user_id=@p1) AND (@p2 IS NULL OR status=@p2) AND (@p3 IS NULL OR created_at >= @p3) AND (@p4 IS NULL OR created_at < @p4)';
  const total = (await pool.query(`SELECT COUNT(*) AS count FROM orders WHERE ${where}`, values))
    .rows[0].count;
  const data = (
    await pool.query(
      `SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC,id OFFSET @p6 ROWS FETCH NEXT @p5 ROWS ONLY`,
      [...values, q.limit, (q.page - 1) * q.limit],
    )
  ).rows;
  return { data: data.map(publicOrder), total, page: q.page, limit: q.limit };
}
