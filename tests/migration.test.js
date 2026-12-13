import { checkSchema } from '../src/readiness.js';
import { test, expect, beforeEach, afterEach, afterAll } from '@jest/globals';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool } from '../src/db.js';
import { config } from '../src/config.js';
if (config.NODE_ENV !== 'test' || !config.DB_NAME.endsWith('_test'))
  throw new Error('Requires test database');
const master = createPool('master');
let database, pool;
beforeEach(async () => {
  database = `orders_migration_${randomUUID().replaceAll('-', '')}_test`;
  await master.batch(`CREATE DATABASE [${database}]`);
  pool = createPool(database);
});
afterAll(() => master.end());
afterEach(async () => {
  await pool.end();
  await master.batch(`DROP DATABASE IF EXISTS [${database}]`);
});
test('forward migration preserves history, flags estimated backfills, and supports legacy orders', async () => {
  const db = pool;
  await db.batch(
    await readFile(new URL('../db/migrations/001_schema.sql', import.meta.url), 'utf8'),
  );
  const user = (
    await db.query(
      "INSERT INTO users(name,email,password_hash) OUTPUT inserted.id VALUES('Legacy','legacy@example.com','test-only')",
    )
  ).rows[0];
  const insert = async (status, history) =>
    (
      await db.query(
        "INSERT INTO orders(user_id,status,total_cents,created_at,updated_at,history) OUTPUT inserted.id VALUES(@p1,@p2,100,'2025-01-01T00:00:00','2025-03-01T00:00:00',@p3)",
        [user.id, status, JSON.stringify(history)],
      )
    ).rows[0].id;
  const exact = await insert('DELIVERED', [
    { status: 'DELIVERED', at: '2025-02-01T01:00:00+01:00' },
  ]);
  const missing = await insert('DELIVERED', [{ status: 'DELIVERED' }]);
  const invalid = await insert('DELIVERED', [{ status: 'DELIVERED', at: 'invalid' }]);
  const pending = await insert('PENDING', []);
  const migration = await readFile(
    new URL('../db/migrations/002_delivery_and_idempotency.sql', import.meta.url),
    'utf8',
  );
  for (const batch of migration.split(/^\s*GO\s*$/im)) await db.batch(batch);
  await db.query(
    `
    INSERT INTO categories(name) VALUES('Legacy');
    INSERT INTO products(category_id,name,stock,price_cents)
      SELECT id,'Legacy',12,100 FROM categories;
    INSERT INTO inventory_movements(product_id,actor_id,quantity,reason)
      SELECT id,@p1,12,'ADJUSTMENT' FROM products;`,
    [user.id],
  );
  const ledger = await readFile(
    new URL('../db/migrations/003_inventory_ledger.sql', import.meta.url),
    'utf8',
  );
  for (const batch of ledger.split(/^\s*GO\s*$/im)) await db.batch(batch);
  const legacy = await db.query(`
    SELECT opening_stock, stock, quantity, adjustment_key, adjustment_result
    FROM products p JOIN inventory_movements m ON m.product_id=p.id`);
  expect(legacy.rows).toMatchObject([
    { opening_stock: null, stock: 12, quantity: 12, adjustment_key: null, adjustment_result: null },
  ]);
  const rows = (await db.query('SELECT * FROM orders')).rows;
  expect(rows.find((o) => o.id === exact).delivered_at.toISOString()).toBe(
    '2025-02-01T00:00:00.000Z',
  );
  expect(rows.find((o) => o.id === exact).delivered_at_estimated).toBe(false);
  for (const id of [missing, invalid]) {
    expect(rows.find((o) => o.id === id).delivered_at.toISOString()).toBe(
      '2025-03-01T00:00:00.000Z',
    );
    expect(rows.find((o) => o.id === id).delivered_at_estimated).toBe(true);
  }
  expect(rows.find((o) => o.id === pending).delivered_at).toBeNull();
  expect(rows.every((o) => o.idempotency_key === null)).toBe(true);
  await expect(
    db.query('UPDATE orders SET delivered_at=NULL WHERE id=@p1', [exact]),
  ).rejects.toMatchObject({ number: 547 });
});

test('a late seed failure rolls back every table and a retry seeds exactly once', async () => {
  await migrate();
  await expect(
    promisify(execFile)(process.execPath, ['scripts/seed.js'], {
      env: { ...process.env, DB_NAME: database, SEED_PASSWORD: 'é'.repeat(8) },
    }),
  ).rejects.toMatchObject({ stderr: expect.stringContaining('SEED_PASSWORD requires') });
  await pool.batch(`
    CREATE TRIGGER test_seed_sale ON inventory_movements AFTER INSERT AS
    IF EXISTS (SELECT 1 FROM inserted WHERE reason='SALE')
      THROW 50004, 'injected seed sale failure', 1;
  `);
  const seed = () =>
    promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('../scripts/seed.js', import.meta.url))],
      { env: { ...process.env, DB_NAME: database, SEED_PASSWORD: 'Seed-only-fixture123!' } },
    );
  const counts = async () =>
    (
      await pool.query(`
    SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM categories) AS categories,
           (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM orders) AS orders,
           (SELECT COUNT(*) FROM order_items) AS items,
           (SELECT COUNT(*) FROM inventory_movements) AS movements
  `)
    ).rows[0];
  try {
    await expect(seed()).rejects.toMatchObject({
      stderr: expect.stringContaining('injected seed sale failure'),
    });
    expect(await counts()).toEqual({
      users: 0,
      categories: 0,
      products: 0,
      orders: 0,
      items: 0,
      movements: 0,
    });
  } finally {
    await pool.batch('DROP TRIGGER test_seed_sale');
  }
  await expect(seed()).resolves.toMatchObject({
    stdout: expect.stringContaining('Seeded 3 users'),
  });
  expect(await counts()).toEqual({
    users: 3,
    categories: 3,
    products: 5,
    orders: 4,
    items: 4,
    movements: 10,
  });
  await expect(seed()).resolves.toMatchObject({ stdout: expect.stringContaining('Seed skipped') });
  expect(await counts()).toMatchObject({ orders: 4, movements: 10 });
});

function migrate() {
  return promisify(execFile)(process.execPath, ['scripts/migrate.js'], {
    env: { ...process.env, DB_NAME: database },
  });
}
test('concurrent migrators apply each file once and readiness rejects missing migrations or objects', async () => {
  await expect(checkSchema(pool)).rejects.toThrow();
  const results = await Promise.all([migrate(), migrate()]);
  expect(
    results
      .map((r) => r.stdout)
      .join('')
      .match(/Applied /g),
  ).toHaveLength(3);
  await checkSchema(pool);
  await pool.batch('ALTER INDEX inventory_actor_key_idx ON inventory_movements DISABLE');
  await expect(checkSchema(pool)).rejects.toThrow('Missing required unique index');
  await pool.batch('ALTER INDEX inventory_actor_key_idx ON inventory_movements REBUILD');
  await pool.query("DELETE FROM schema_migrations WHERE name='003_inventory_ledger.sql'");
  await expect(checkSchema(pool)).rejects.toThrow('Required migrations');
  await pool.query(
    "INSERT INTO schema_migrations(name) VALUES('003_inventory_ledger.sql'); DROP TABLE inventory_movements",
  );
  await expect(checkSchema(pool)).rejects.toThrow();
});
