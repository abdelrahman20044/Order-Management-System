import { pool } from '../db.js';
import { requireFound } from '../errors.js';
export function productColumns(alias) {
  return [
    'id',
    'category_id',
    'name',
    'description',
    'price_cents',
    'stock',
    'active',
    'created_at',
  ]
    .map((column) => `${alias}.${column}`)
    .join(', ');
}
export const categories = async () =>
  (await pool.query('SELECT * FROM categories WHERE active=1 ORDER BY name')).rows;
export async function category(id) {
  return requireFound(
    (await pool.query('SELECT * FROM categories WHERE id=@p1 AND active=1', [id])).rows[0],
  );
}
export async function saveCategory(id, { name, active }) {
  return requireFound(
    (
      await pool.query(
        id
          ? 'UPDATE categories SET name=@p1,active=COALESCE(@p2,active) OUTPUT inserted.* WHERE id=@p3'
          : 'INSERT INTO categories(name,active) OUTPUT inserted.* VALUES(@p1,COALESCE(@p2,1))',
        id ? [name, active ?? null, id] : [name, active ?? null],
      )
    ).rows[0],
  );
}
export async function deleteCategory(id) {
  requireFound(
    (await pool.query('UPDATE categories SET active=0 OUTPUT inserted.id WHERE id=@p1', [id]))
      .rows[0],
  );
}
export async function products(q) {
  const values = [
    q.q ? `%${q.q.replaceAll('[', '[[]')}%` : null,
    q.category_id ?? null,
    q.available === undefined ? null : q.available === 'true',
  ];
  const where = `p.active=1 AND c.active=1 AND (@p1 IS NULL OR p.name COLLATE Latin1_General_100_CI_AS_SC LIKE @p1 OR p.description COLLATE Latin1_General_100_CI_AS_SC LIKE @p1) AND (@p2 IS NULL OR p.category_id=@p2) AND (@p3 IS NULL OR CASE WHEN p.stock>0 THEN 1 ELSE 0 END=@p3)`;
  const total = (
    await pool.query(
      `SELECT COUNT(*) AS count FROM products p JOIN categories c ON c.id=p.category_id WHERE ${where}`,
      values,
    )
  ).rows[0].count;
  // sort and direction originate exclusively from a Zod enum, never raw client input.
  const sort = { name: 'p.name', price_cents: 'p.price_cents', created_at: 'p.created_at' }[q.sort];
  const data = (
    await pool.query(
      `SELECT ${productColumns('p')},c.name AS category_name FROM products p JOIN categories c ON c.id=p.category_id WHERE ${where} ORDER BY ${sort} ${q.direction === 'asc' ? 'ASC' : 'DESC'},p.id OFFSET @p5 ROWS FETCH NEXT @p4 ROWS ONLY`,
      [...values, q.limit, (q.page - 1) * q.limit],
    )
  ).rows;
  return { data, total, page: q.page, limit: q.limit };
}
export async function product(id) {
  return requireFound(
    (
      await pool.query(
        `SELECT ${productColumns('p')},c.name AS category_name FROM products p JOIN categories c ON c.id=p.category_id WHERE p.id=@p1 AND p.active=1 AND c.active=1`,
        [id],
      )
    ).rows[0],
  );
}
export async function saveProduct(id, p) {
  const vals = [p.category_id, p.name, p.description, p.price_cents, p.active ?? null];
  return requireFound(
    (
      await pool.query(
        id
          ? `UPDATE products SET category_id=@p1,name=@p2,description=@p3,price_cents=@p4,active=COALESCE(@p5,active) OUTPUT ${productColumns('inserted')} WHERE id=@p6`
          : `INSERT INTO products(category_id,name,description,price_cents,active,opening_stock) OUTPUT ${productColumns('inserted')} VALUES(@p1,@p2,@p3,@p4,COALESCE(@p5,1),0)`,
        id ? [...vals, id] : vals,
      )
    ).rows[0],
  );
}
export async function deleteProduct(id) {
  requireFound(
    (await pool.query('UPDATE products SET active=0 OUTPUT inserted.id WHERE id=@p1', [id]))
      .rows[0],
  );
}
