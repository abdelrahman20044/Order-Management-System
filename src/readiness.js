import { readdir } from 'node:fs/promises';
import { pool } from './db.js';

const files = (await readdir(new URL('../db/migrations/', import.meta.url))).filter((name) =>
  name.endsWith('.sql'),
);
export async function checkSchema(db = pool) {
  const { rows } = await db.query(`
    SELECT name FROM dbo.schema_migrations;
    SELECT TOP (0) u.id, u.email, u.password_hash, u.role, t.token_hash,t.family_id,t.revoked_at,t.expires_at,
      c.active,p.stock,p.opening_stock,p.price_cents,o.history,o.delivered_at,o.delivered_at_estimated,
      o.idempotency_key,o.request_hash,i.unit_price_cents,m.adjustment_key,m.adjustment_result
    FROM dbo.users u, dbo.refresh_tokens t, dbo.categories c, dbo.products p,
         dbo.orders o, dbo.order_items i, dbo.inventory_movements m;`);
  const applied = new Set(rows.map((row) => row.name));
  if (!files.length || files.some((file) => !applied.has(file)))
    throw new Error('Required migrations are missing');
}
