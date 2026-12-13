import { performance } from 'node:perf_hooks';
import { pool, transaction } from '../src/db.js';
import { config } from '../src/config.js';
import { create } from '../src/services/orders.js';

if (!config.DB_NAME.endsWith('_test') || config.NODE_ENV === 'production')
  throw new Error('Benchmark requires a disposable seeded _test database');

const rollback = new Error('Discard sample');
try {
  const user = (await pool.query("SELECT TOP (1) id, role FROM users WHERE role='customer'"))
    .rows[0];
  const products = (
    await pool.query(`
    INSERT INTO products(category_id, name, price_cents, stock)
      OUTPUT inserted.id AS product_id, 1 AS quantity
    SELECT TOP (100) c.id, 'Disposable sample', 2500, 1000
    FROM categories c CROSS JOIN sys.all_objects a WHERE c.active=1`)
  ).rows;
  try {
    async function sample(items) {
      let calls = 0;
      let duration;
      try {
        await transaction(async (db) => {
          const start = performance.now();
          await create(items, user, undefined, {
            async query(...args) {
              calls++;
              try {
                return await db.query(...args);
              } catch (error) {
                if (error.number === 1205) console.log('DEADLOCK', args[0]);
                throw error;
              }
            },
          });
          duration = performance.now() - start;
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
      return { calls, ms: Math.round(duration * 10) / 10 };
    }
    for (const n of [1, 10, 100]) {
      const items = products.slice(0, n);
      await sample(items);
      const samples = [];
      for (let i = 0; i < 5; i++) samples.push(await sample(items));
      console.log('BENCH', n, JSON.stringify(samples.sort((a, b) => a.ms - b.ms)));
    }
    await Promise.all(products.slice(0, 5).map(() => pool.query('SELECT 1')));
    for (const hot of [false, true]) {
      const start = performance.now();
      const results = await Promise.allSettled(
        products.slice(0, 5).map((p) => sample([hot ? products[0] : p])),
      );
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
      console.log('VICTIMS', results.filter((r) => r.status === 'rejected').length);
      console.log('FIVE BUYERS', hot ? 'shared' : 'distinct', performance.now() - start);
    }
  } finally {
    for (const p of products) await pool.query('DELETE FROM products WHERE id=@p1', [p.product_id]);
  }
} finally {
  await pool.end();
}
