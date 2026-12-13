import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeAll, beforeEach, afterAll, describe, test, expect } from '@jest/globals';
import request from 'supertest';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { app } from '../src/app.js';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
// Destructive fixture reset must never target a normal application database.
if (config.NODE_ENV !== 'test' || !config.DB_NAME.endsWith('_test'))
  throw new Error('Tests require NODE_ENV=test and a database name ending in _test');
const ids = { admin: randomUUID(), customer: randomUUID(), other: randomUUID() };
const password = 'Test-only-password123!';
let hash, category, product, second;
const token = (role) =>
  jwt.sign({}, config.JWT_SECRET, {
    subject: ids[role],
    issuer: 'orders-api',
    audience: 'orders-client',
    expiresIn: '15m',
    algorithm: 'HS256',
  });
const api = (method, path, role = 'customer') => {
  const agent = request(app);
  return agent[method](`/api${path}`).set('Authorization', `Bearer ${token(role)}`);
};
const buy = (quantity = 1, p = product) =>
  api('post', '/orders').send({ items: [{ product_id: p.id, quantity }] });
const stock = async (id) =>
  (await pool.query('SELECT stock FROM products WHERE id=@p1', [id])).rows[0].stock;
const count = async (table) => (await pool.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n;
beforeAll(async () => {
  hash = await bcrypt.hash(password, 12);
  await pool.query('SELECT 1');
});
beforeEach(async () => {
  await pool.query(
    'DELETE FROM inventory_movements; DELETE FROM order_items; DELETE FROM orders; DELETE FROM refresh_tokens; DELETE FROM products; DELETE FROM categories; DELETE FROM users;',
  );
  for (const [role, id] of Object.entries(ids))
    await pool.query(
      'INSERT INTO users(id,name,email,password_hash,role) VALUES(@p1,@p2,@p3,@p4,@p5)',
      [id, role, `${role}@example.com`, hash, role === 'admin' ? 'admin' : 'customer'],
    );
  category = (
    await pool.query("INSERT INTO categories(name) OUTPUT inserted.* VALUES('Electronics')")
  ).rows[0];
  product = (
    await pool.query(
      "INSERT INTO products(category_id,name,price_cents,stock) OUTPUT inserted.* VALUES(@p1,'Mouse',2500,5)",
      [category.id],
    )
  ).rows[0];
  second = (
    await pool.query(
      "INSERT INTO products(category_id,name,price_cents,stock) OUTPUT inserted.* VALUES(@p1,'Keyboard',6500,4)",
      [category.id],
    )
  ).rows[0];
});
afterAll(async () => {
  await pool.end();
});
describe('authentication and permissions', () => {
  test('registers without privilege escalation or exposing hashes', async () => {
    const r = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Maya', email: 'MAYA@example.com', password });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ role: 'customer', email: 'maya@example.com' });
    expect(r.body.password_hash).toBeUndefined();
    expect(
      (
        await request(app)
          .post('/api/auth/register')
          .send({ name: 'Bad', email: 'bad@example.com', password, role: 'admin' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/auth/register')
          .send({ name: 'Maya', email: 'maya@example.com', password })
      ).status,
    ).toBe(409);
  });
  test('registration and login enforce the same UTF-8 byte ceiling', async () => {
    for (const value of ['é'.repeat(37), 'é'.repeat(8)]) {
      await request(app)
        .post('/api/auth/register')
        .send({ name: 'Ada', email: 'ada@example.com', password: value })
        .expect(400);
      await request(app)
        .post('/api/auth/login')
        .send({ email: 'ada@example.com', password: value })
        .expect(400);
    }
    const valid = { email: 'ada@example.com', password: 'é'.repeat(36) };
    await request(app)
      .post('/api/auth/register')
      .send({ ...valid, name: 'Ada' })
      .expect(201);
    await request(app).post('/api/auth/login').send(valid).expect(200);
  });
  test('malformed refresh cookies are rejected and cleared', async () => {
    for (const path of ['refresh', 'logout']) {
      for (const value of ['short', 'j%3A%7B%7D']) {
        const r = await request(app)
          .post('/api/auth/' + path)
          .set('Cookie', 'refresh_token=' + value)
          .expect(401);
        expect(r.headers['set-cookie'][0]).toContain('refresh_token=;');
      }
    }
    await request(app).post('/api/auth/logout').expect(204);
  });
  test('failed rotation retains the cookie and rolls back revocation', async () => {
    const r = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@example.com', password })
      .expect(200);
    const cookie = r.headers['set-cookie'][0].split(';')[0];
    const rotate = () => request(app).post('/api/auth/refresh').set('Cookie', cookie);
    await pool.batch(
      "CREATE TRIGGER fail_rotation ON refresh_tokens AFTER INSERT AS BEGIN THROW 50002,'test rotation failure',1; END",
    );
    try {
      const result = await rotate().expect(500);
      expect(result.headers['set-cookie']).toBeUndefined();
      expect(result.body.error.code).toBe('INTERNAL_ERROR');
    } finally {
      await pool.batch('DROP TRIGGER fail_rotation');
    }
    await rotate().expect(200);
  });
  test('logout racing rotation leaves no live token', async () => {
    const r = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@example.com', password })
      .expect(200);
    const cookie = r.headers['set-cookie'][0].split(';')[0];
    const [rotation, logout] = await Promise.all(
      ['refresh', 'logout'].map((path) =>
        request(app)
          .post('/api/auth/' + path)
          .set('Cookie', cookie),
      ),
    );
    expect([200, 401]).toContain(rotation.status);
    expect(logout.status).toBe(204);
    expect(
      (await pool.query('SELECT id FROM refresh_tokens WHERE revoked_at IS NULL')).rows,
    ).toHaveLength(0);
  });
  test('logs in, rotates, detects replay and revokes the family', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@example.com', password });
    expect(login.status).toBe(200);
    expect(login.body.refresh).toBeUndefined();
    expect(login.body.user.password_hash).toBeUndefined();
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    expect(login.headers['set-cookie'][0]).toContain('HttpOnly');
    expect(login.headers['set-cookie'][0]).toContain('SameSite=Strict');
    const row = (await pool.query('SELECT token_hash FROM refresh_tokens')).rows[0];
    expect(row.token_hash).toHaveLength(64);
    expect(cookie).not.toContain(row.token_hash);
    expect(
      (
        await request(app)
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${login.body.accessToken}`)
      ).status,
    ).toBe(200);
    const rotated = await request(app).post('/api/auth/refresh').set('Cookie', cookie);
    expect(rotated.status).toBe(200);
    const next = rotated.headers['set-cookie'][0].split(';')[0];
    expect(next).not.toBe(cookie);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', cookie)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', next)).status).toBe(401);
  });
  test('concurrent refreshes leave a replayed family revoked', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@example.com', password });
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const results = await Promise.all(
      Array.from({ length: 2 }, () => request(app).post('/api/auth/refresh').set('Cookie', cookie)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const next = results.find((r) => r.status === 200).headers['set-cookie'][0].split(';')[0];
    expect((await request(app).post('/api/auth/refresh').set('Cookie', next)).status).toBe(401);
  });
  test('rejects bad credentials, expired refresh and disallowed origins; logout revokes', async () => {
    expect(
      (
        await request(app)
          .post('/api/auth/login')
          .send({ email: 'customer@example.com', password: 'wrong-password' })
      ).status,
    ).toBe(401);
    expect((await request(app).post('/api/auth/refresh')).status).toBe(401);
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@example.com', password });
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    expect(
      (
        await request(app)
          .post('/api/auth/refresh')
          .set('Cookie', cookie)
          .set('Origin', 'https://evil.example')
      ).status,
    ).toBe(403);
    expect((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status).toBe(204);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', cookie)).status).toBe(401);
    const again = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@example.com', password });
    await pool.query('UPDATE refresh_tokens SET expires_at=DATEADD(second,-1,SYSUTCDATETIME())');
    expect(
      (
        await request(app)
          .post('/api/auth/refresh')
          .set('Cookie', again.headers['set-cookie'][0].split(';')[0])
      ).status,
    ).toBe(401);
  });
  test('requires authentication, rejects forged tokens, and restricts admin actions', async () => {
    expect((await request(app).get('/api/orders')).status).toBe(401);
    expect(
      (await request(app).get('/api/orders').set('Authorization', 'Bearer forged')).status,
    ).toBe(401);
    expect((await api('post', '/categories').send({ name: 'Home' })).status).toBe(403);
    expect((await api('get', '/reports/revenue')).status).toBe(403);
    expect(
      (await api('post', `/products/${product.id}/inventory`).send({ quantity: 1 })).status,
    ).toBe(403);
  });
});
describe('catalog, validation and inventory', () => {
  test('category CRUD and deactivation hide catalog listings', async () => {
    const c = await api('post', '/categories', 'admin').send({ name: 'Home' });
    expect(c.status).toBe(201);
    expect((await api('get', `/categories/${c.body.id}`)).body.name).toBe('Home');
    expect(
      (await api('put', `/categories/${c.body.id}`, 'admin').send({ name: 'Kitchen' })).body.name,
    ).toBe('Kitchen');
    expect((await api('delete', `/categories/${c.body.id}`, 'admin')).status).toBe(200);
    expect((await api('get', '/categories')).body.map((c) => c.name)).not.toContain('Kitchen');
    expect((await api('get', `/categories/${c.body.id}`)).status).toBe(404);
    await api('delete', `/categories/${category.id}`, 'admin');
    expect((await api('get', '/products')).body.total).toBe(0);
    expect((await buy()).status).toBe(409);
  });
  test('product CRUD, parameterized search, pagination and sorting', async () => {
    const data = {
      category_id: category.id,
      name: 'Bottle',
      price_cents: 2200,
      description: 'Steel',
    };
    const p = await api('post', '/products', 'admin').send(data);
    expect(p.status).toBe(201);
    expect(p.body.stock).toBe(0);
    const result = await api(
      'get',
      `/products?category_id=${category.id}&sort=price_cents&direction=asc&limit=1`,
    );
    expect(result.body.total).toBe(3);
    expect(result.body.data[0].name).toBe('Bottle');
    expect((await api('get', '/products?q=Mouse')).body.data[0].category_name).toBe('Electronics');
    expect((await api('get', '/products?q=%27%20OR%201%3D1--')).body.total).toBe(0);
    expect((await api('get', '/products?available=true')).body.total).toBe(2);
    expect(
      (await api('put', `/products/${p.body.id}`, 'admin').send({ ...data, price_cents: 2300 }))
        .body.price_cents,
    ).toBe(2300);
    await api('delete', `/products/${p.body.id}`, 'admin');
    expect((await api('get', `/products/${p.body.id}`)).status).toBe(404);
  });
  test('editing deactivated catalog entries preserves their status unless explicitly reactivated', async () => {
    await api('delete', `/products/${product.id}`, 'admin');
    const updated = await api('put', `/products/${product.id}`, 'admin').send({
      category_id: category.id,
      name: 'Updated product',
      price_cents: 2500,
    });
    expect(updated.body.active).toBe(false);
    expect((await api('get', `/products/${product.id}`)).status).toBe(404);
    await api('delete', `/categories/${category.id}`, 'admin');
    const hidden = await api('put', `/categories/${category.id}`, 'admin').send({
      name: 'Updated category',
    });
    expect(hidden.body.active).toBe(false);
    const active = await api('put', `/categories/${category.id}`, 'admin').send({
      name: 'Updated category',
      active: true,
    });
    expect(active.body.active).toBe(true);
    expect((await api('get', `/categories/${category.id}`)).status).toBe(200);
  });
  test('rejects invalid IDs, unsupported sort, floats, excessive quantities and client prices', async () => {
    for (const url of [
      '/products?sort=stock;DROP',
      '/products?direction=sideways',
      '/products?limit=101',
      '/orders?from=tomorrow',
      '/orders?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z',
      '/products/not-uuid',
    ])
      expect((await api('get', url)).status).toBe(400);
    expect(
      (
        await api('post', '/products', 'admin').send({
          category_id: category.id,
          name: 'Bad',
          price_cents: 1.5,
        })
      ).status,
    ).toBe(400);
    for (const quantity of [0, -1, 1.5, 101]) expect((await buy(quantity)).status).toBe(400);
    expect(
      (
        await api('post', '/orders').send({
          items: [{ product_id: product.id, quantity: 1, price_cents: 1 }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api('post', '/orders').send({
          items: [
            { product_id: product.id, quantity: 1 },
            { product_id: product.id, quantity: 2 },
          ],
        })
      ).status,
    ).toBe(400);
  });
  test('adjusts stock with an audit trail and prevents negative inventory', async () => {
    expect(
      (await api('post', `/products/${product.id}/inventory`, 'admin').send({ quantity: 3 })).body
        .stock,
    ).toBe(8);
    expect(
      (await api('post', `/products/${product.id}/inventory`, 'admin').send({ quantity: -9 }))
        .status,
    ).toBe(409);
    expect(await stock(product.id)).toBe(8);
    expect(await count('inventory_movements')).toBe(1);
    expect(
      (await api('post', `/products/${product.id}/inventory`, 'admin').send({ quantity: 2 }))
        .status,
    ).toBe(200);
    expect(await count('inventory_movements')).toBe(2);
  });
  test('returns consistent errors, request IDs, security headers and database health', async () => {
    const r = await request(app).get('/health');
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ok');
    expect(r.headers['x-request-id']).toBeDefined();
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    const bad = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{oops');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    expect((await request(app).get('/missing')).status).toBe(404);
  });
});
describe('transactional orders', () => {
  test('creates multi-item order with server totals and price/name snapshots', async () => {
    const r = await api('post', '/orders').send({
      items: [
        { product_id: product.id, quantity: 2 },
        { product_id: second.id, quantity: 1 },
      ],
    });
    expect(r.status).toBe(201);
    expect(r.body.total_cents).toBe('11500');
    expect(r.body.items).toHaveLength(2);
    expect(await stock(product.id)).toBe(3);
    expect(await count('inventory_movements')).toBe(2);
    await pool.query("UPDATE products SET price_cents=9999,name='Changed' WHERE id=@p1", [
      product.id,
    ]);
    const old = await api('get', `/orders/${r.body.id}`);
    expect(old.body.items.find((i) => i.product_id === product.id)).toMatchObject({
      unit_price_cents: 2500,
      product_name: 'Mouse',
    });
  });
  test('insufficient, missing and inactive products leave no partial writes', async () => {
    expect(
      (
        await api('post', '/orders').send({
          items: [
            { product_id: product.id, quantity: 1 },
            { product_id: second.id, quantity: 5 },
          ],
        })
      ).status,
    ).toBe(409);
    expect((await buy(1, { id: randomUUID() })).status).toBe(404);
    await pool.query('UPDATE products SET active=0 WHERE id=@p1', [product.id]);
    expect((await buy()).status).toBe(409);
    expect(await stock(product.id)).toBe(5);
    expect(await count('orders')).toBe(0);
    expect(await count('order_items')).toBe(0);
    expect(await count('inventory_movements')).toBe(0);
  });
  test('rolls back stock, order and items when a later inventory insert fails', async () => {
    await pool.batch(`
      CREATE TRIGGER test_sale_failure ON inventory_movements AFTER INSERT AS
      IF EXISTS (SELECT 1 FROM inserted WHERE reason='SALE')
        THROW 50003, 'injected test failure', 1;
    `);
    try {
      expect(
        (
          await api('post', '/orders')
            .set('Idempotency-Key', 'late-failure')
            .send({ items: [{ product_id: product.id, quantity: 1 }] })
        ).status,
      ).toBe(500);
      expect(await stock(product.id)).toBe(5);
      expect(await count('orders')).toBe(0);
      expect(await count('order_items')).toBe(0);
      expect(await count('inventory_movements')).toBe(0);
    } finally {
      await pool.query('DROP TRIGGER test_sale_failure');
    }
    const retry = await api('post', '/orders')
      .set('Idempotency-Key', 'late-failure')
      .send({ items: [{ product_id: product.id, quantity: 1 }] });
    expect(retry.status).toBe(201);
    expect(await count('orders')).toBe(1);
    expect(await stock(product.id)).toBe(4);
  });
  test('concurrent last-unit purchases cannot oversell', async () => {
    await pool.query('UPDATE products SET stock=1 WHERE id=@p1', [product.id]);
    const results = await Promise.all([buy(), buy(), buy(), buy()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await stock(product.id)).toBe(0);
    expect(await count('orders')).toBe(1);
    expect(await count('inventory_movements')).toBe(1);
  });
  test('opposite multi-product request ordering completes without deadlocks', async () => {
    const a = [
      { product_id: product.id, quantity: 1 },
      { product_id: second.id, quantity: 1 },
    ];
    const r = await Promise.all([
      api('post', '/orders').send({ items: a }),
      api('post', '/orders').send({ items: [...a].reverse() }),
    ]);
    expect(r.map((r) => r.status)).toEqual([201, 201]);
    expect(await stock(product.id)).toBe(3);
    expect(await stock(second.id)).toBe(2);
  });
  test('concurrent admin decrements are atomic', async () => {
    const results = await Promise.all([
      api('post', `/products/${product.id}/inventory`, 'admin').send({ quantity: -4 }),
      api('post', `/products/${product.id}/inventory`, 'admin').send({ quantity: -4 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(product.id)).toBe(1);
  });
  test('concurrent cancellation restores stock exactly once', async () => {
    const order = await buy(2);
    const results = await Promise.all([
      api('post', `/orders/${order.body.id}/cancel`),
      api('post', `/orders/${order.body.id}/cancel`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(product.id)).toBe(5);
    expect(
      (
        await pool.query(
          "SELECT COUNT(*) AS n FROM inventory_movements WHERE reason='CANCELLATION'",
        )
      ).rows[0].n,
    ).toBe(1);
  });
  test('enforces lifecycle, cancellation boundaries and audit history', async () => {
    const o = (await buy()).body;
    expect(
      (await api('patch', `/orders/${o.id}/status`, 'admin').send({ status: 'DELIVERED' })).status,
    ).toBe(409);
    expect(
      (await api('patch', `/orders/${o.id}/status`).send({ status: 'CONFIRMED' })).status,
    ).toBe(403);
    for (const status of ['CONFIRMED', 'SHIPPED', 'DELIVERED'])
      expect((await api('patch', `/orders/${o.id}/status`, 'admin').send({ status })).status).toBe(
        200,
      );
    expect((await api('post', `/orders/${o.id}/cancel`)).status).toBe(409);
    const h = await api('get', `/orders/${o.id}/history`);
    expect(h.body.map((h) => h.status)).toEqual(['PENDING', 'CONFIRMED', 'SHIPPED', 'DELIVERED']);
    expect(h.body.every((h) => h.at && h.actor_id)).toBe(true);
  });
  test('cancels confirmed orders and preserves inventory when cancellation cannot fit', async () => {
    const o = (await buy()).body;
    await api('patch', `/orders/${o.id}/status`, 'admin').send({ status: 'CONFIRMED' });
    await pool.query('UPDATE products SET stock=1000000 WHERE id=@p1', [product.id]);
    expect((await api('post', `/orders/${o.id}/cancel`)).status).toBe(409);
    expect((await api('get', `/orders/${o.id}`)).body.status).toBe('CONFIRMED');
    await pool.query('UPDATE products SET stock=4 WHERE id=@p1', [product.id]);
    expect((await api('post', `/orders/${o.id}/cancel`)).status).toBe(200);
    expect(await stock(product.id)).toBe(5);
  });
  test('hides other customers orders and scopes lists by owner and dates', async () => {
    const o = (await buy()).body;
    for (const path of [`/orders/${o.id}`, `/orders/${o.id}/history`])
      expect((await api('get', path, 'other')).status).toBe(404);
    expect((await api('post', `/orders/${o.id}/cancel`, 'other')).status).toBe(404);
    expect((await api('get', '/orders', 'other')).body.total).toBe(0);
    expect((await api('get', '/orders?status=PENDING&limit=1')).body.total).toBe(1);
    expect((await api('get', '/orders?from=2099-01-01T00:00:00Z')).body.total).toBe(0);
    expect((await api('get', `/orders/${o.id}`, 'admin')).status).toBe(200);
  });
});
describe('SQL reports', () => {
  test('counts delivered revenue, product ranks, months, low stock and customers accurately', async () => {
    const a = (await buy(2)).body;
    for (const status of ['CONFIRMED', 'SHIPPED', 'DELIVERED'])
      await api('patch', `/orders/${a.id}/status`, 'admin').send({ status });
    await buy(); // Pending order must not inflate revenue.
    const report = async (name) => (await api('get', `/reports/${name}`, 'admin')).body;
    expect((await report('revenue'))[0]).toMatchObject({
      revenue_cents: '5000',
      delivered_orders: 1,
    });
    expect((await report('top-products'))[0]).toMatchObject({
      id: product.id,
      units: 2,
      revenue_cents: '5000',
      sales_rank: '1',
    });
    expect(await report('order-counts')).toEqual(
      expect.arrayContaining([
        { status: 'PENDING', count: 1 },
        { status: 'DELIVERED', count: 1 },
      ]),
    );
    expect((await report('monthly-sales'))[0]).toMatchObject({
      revenue_cents: '5000',
      orders: 1,
      change_from_previous_active_month_cents: null,
    });
    expect(await report('low-stock?threshold=2')).toHaveLength(1);
    const customers = await report('customer-history');
    expect(customers.find((c) => c.id === ids.customer)).toMatchObject({
      order_count: 2,
      lifetime_revenue_cents: '5000',
    });
    expect(customers.find((c) => c.id === ids.other).order_count).toBe(0);
    expect((await report('revenue?from=2099-01-01T00:00:00Z'))[0].revenue_cents).toBe('0');
    expect(await report(`customers/${ids.customer}/orders`)).toHaveLength(2);
  });
});
describe('report date boundaries and rate limiting', () => {
  test('groups UTC months, computes window differences and applies half-open ranges', async () => {
    const a = (await buy()).body,
      b = (await buy(2)).body;
    for (const id of [a.id, b.id])
      for (const status of ['CONFIRMED', 'SHIPPED', 'DELIVERED'])
        expect((await api('patch', `/orders/${id}/status`, 'admin').send({ status })).status).toBe(
          200,
        );
    await pool.query("UPDATE orders SET delivered_at='2025-01-01T00:00:00' WHERE id=@p1", [a.id]);
    await pool.query("UPDATE orders SET delivered_at='2025-02-01T00:00:00' WHERE id=@p1", [b.id]);
    const months = (await api('get', '/reports/monthly-sales', 'admin')).body;
    expect(months).toHaveLength(2);
    expect(months[1].change_from_previous_active_month_cents).toBe('2500');
    const r = await api(
      'get',
      '/reports/revenue?from=2025-01-01T00:00:00Z&to=2025-02-01T00:00:00Z',
      'admin',
    );
    expect(r.body[0]).toMatchObject({ revenue_cents: '2500', delivered_orders: 1 });
  });
  test('uses offset-aware report bounds below one millisecond', async () => {
    const order = (await buy()).body;
    for (const status of ['CONFIRMED', 'SHIPPED', 'DELIVERED']) {
      const response = await api('patch', `/orders/${order.id}/status`, 'admin').send({ status });
      expect(response.status).toBe(200);
    }
    await pool.query("UPDATE orders SET delivered_at='2025-01-01T00:00:00.0004567' WHERE id=@p1", [
      order.id,
    ]);
    const range = 'from=2025-01-01T01:00:00.0004%2B01:00&to=2025-01-01T00:00:00.0005Z';
    const result = await api('get', `/reports/revenue?${range}`, 'admin');
    expect(result.status).toBe(200);
    expect(result.body[0]).toEqual({ revenue_cents: '2500', delivered_orders: 1 });
  });
  test('auth endpoints enforce a rate limit', async () => {
    let limited = false;
    for (let i = 0; i < 101; i++) {
      const r = await request(app).post('/api/auth/refresh');
      if (r.status === 429) {
        limited = true;
        break;
      }
      expect(r.status).toBe(401);
    }
    expect(limited).toBe(true);
  });
});
describe('order creation idempotency', () => {
  const send = (key, items = [{ product_id: product.id, quantity: 1 }], role = 'customer') =>
    api('post', '/orders', role).set('Idempotency-Key', key).send({ items });
  test('retries return one order without rechecking changed stock/prices; metadata stays private', async () => {
    const a = await send('retry-1');
    expect(a.status).toBe(201);
    await pool.query('UPDATE products SET stock=0,price_cents=9000 WHERE id=@p1', [product.id]);
    const b = await send('retry-1');
    expect(b.status).toBe(201);
    expect(b.body).toEqual(a.body);
    expect(b.body.request_hash).toBeUndefined();
    expect(b.body.idempotency_key).toBeUndefined();
    const list = await api('get', '/orders');
    expect(list.body.data[0].request_hash).toBeUndefined();
    expect(await count('orders')).toBe(1);
    expect(await count('inventory_movements')).toBe(1);
  });
  test('concurrent identical retries create exactly one order and stock deduction', async () => {
    const r = await Promise.all(Array.from({ length: 5 }, () => send('concurrent')));
    expect(r.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(r.map((r) => r.body.id)).size).toBe(1);
    expect(await stock(product.id)).toBe(4);
    expect(await count('order_items')).toBe(1);
    expect(await count('inventory_movements')).toBe(1);
  });
  test('same key with changed quantity/products conflicts, including concurrent requests', async () => {
    const r = await Promise.all([
      send('conflict'),
      send('conflict', [{ product_id: product.id, quantity: 2 }]),
    ]);
    expect(r.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(r.find((r) => r.status === 409).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await send('conflict', [{ product_id: second.id, quantity: 1 }])).status).toBe(409);
    expect(await count('orders')).toBe(1);
  });
  test('keys are scoped to customers and distinct keys/no key create independent orders', async () => {
    await pool.query('UPDATE products SET stock=6 WHERE id=@p1', [product.id]);
    const a = await send('shared'),
      b = await send('shared', undefined, 'other');
    expect(a.body.id).not.toBe(b.body.id);
    expect(b.body.user_id).toBe(ids.other);
    expect((await send('different')).status).toBe(201);
    const caseVariant = await send('Shared');
    expect(caseVariant.status).toBe(201);
    expect(caseVariant.body.id).not.toBe(a.body.id);
    expect((await buy()).status).toBe(201);
    expect((await buy()).status).toBe(201);
    expect(await count('orders')).toBe(6);
  });
  test('item ordering and UUID casing do not change canonical payload; cancellation is not a new purchase', async () => {
    const items = [
      { product_id: product.id, quantity: 1 },
      { product_id: second.id, quantity: 2 },
    ];
    const a = await send('canonical', items);
    const b = await send(
      'canonical',
      [...items].reverse().map((i) => ({ ...i, product_id: i.product_id.toUpperCase() })),
    );
    expect(b.status).toBe(201);
    expect(b.body.id).toBe(a.body.id);
    await api('post', `/orders/${a.body.id}/cancel`);
    const c = await send('canonical', items);
    expect(c.body.status).toBe('CANCELLED');
    expect(await stock(product.id)).toBe(5);
  });
  test('failed transactions do not consume keys, and invalid keys are rejected', async () => {
    for (const key of ['', 'bad key', 'a'.repeat(129)]) expect((await send(key)).status).toBe(400);
    await pool.query('UPDATE products SET stock=0 WHERE id=@p1', [product.id]);
    expect((await send('retry-failed')).status).toBe(409);
    await pool.query('UPDATE products SET stock=5 WHERE id=@p1', [product.id]);
    expect((await send('retry-failed')).status).toBe(201);
    expect(await count('orders')).toBe(1);
  });
});
describe('delivery-based sales dates', () => {
  test('creation and delivery in different months use the correct event in every report', async () => {
    const o = (await buy()).body;
    expect(o.delivered_at).toBeNull();
    await pool.query("UPDATE orders SET created_at='2025-01-10T00:00:00' WHERE id=@p1", [o.id]);
    for (const status of ['CONFIRMED', 'SHIPPED', 'DELIVERED']) {
      const r = await api('patch', `/orders/${o.id}/status`, 'admin').send({ status });
      expect(r.status).toBe(200);
      if (status === 'DELIVERED') {
        expect(r.body.delivered_at).toBeTruthy();
        expect(r.body.delivered_at_estimated).toBe(false);
      } else expect(r.body.delivered_at).toBeNull();
    }
    await pool.query("UPDATE orders SET delivered_at='2025-02-01T00:00:00' WHERE id=@p1", [o.id]);
    const jan = 'from=2025-01-01T00:00:00Z&to=2025-02-01T00:00:00Z',
      feb = 'from=2025-02-01T00:00:00Z&to=2025-03-01T00:00:00Z';
    const report = async (name, range) =>
      (await api('get', `/reports/${name}?${range}`, 'admin')).body;
    expect((await report('revenue', jan))[0].revenue_cents).toBe('0');
    expect((await report('revenue', feb))[0].revenue_cents).toBe('2500');
    expect(await report('monthly-sales', jan)).toHaveLength(0);
    expect((await report('monthly-sales', feb))[0].revenue_cents).toBe('2500');
    expect(await report('top-products', jan)).toHaveLength(0);
    expect((await report('top-products', feb))[0].units).toBe(1);
    expect(await report('order-counts', jan)).toEqual([{ status: 'DELIVERED', count: 1 }]);
    expect(await report('order-counts', feb)).toHaveLength(0);
    const customer = (await report('customer-history', feb)).find((c) => c.id === ids.customer);
    expect(customer).toMatchObject({
      order_count: 0,
      revenue_cents: '2500',
      lifetime_revenue_cents: '2500',
      last_order_at: null,
    });
    expect(
      (await report('customer-history', jan)).find((c) => c.id === ids.customer),
    ).toMatchObject({ order_count: 1, lifetime_revenue_cents: '0' });
    expect((await api('get', `/orders?${jan}`)).body.total).toBe(1);
    expect((await api('get', `/orders?${feb}`)).body.total).toBe(0);
    expect(await report(`customers/${ids.customer}/orders`, jan)).toHaveLength(1);
  });
});

const adjust = (quantity, key, id = product.id, role = 'admin') =>
  api('post', `/products/${id}/inventory`, role).set('Idempotency-Key', key).send({ quantity });
const reconciliation = '/reports/inventory-reconciliation';
const ledger = () => `/products/${product.id}/inventory/movements`;
test('adjustment receipt survives retries, later changes and changed-payload conflicts', async () => {
  const [a, b] = await Promise.all([adjust(2, 'abc'), adjust(2, 'abc', product.id.toUpperCase())]);
  expect(a.status).toBe(200);
  expect(b.status).toBe(200);
  expect(a.body.stock).toBe(7);
  expect(b.body).toEqual(a.body);
  expect(a.body.opening_stock).toBeUndefined();
  expect(await count('inventory_movements')).toBe(1);
  await adjust(3, 'abc').expect(409);
  await adjust(2, 'abc', second.id).expect(409);
  await adjust(-1, 'ABC').expect(200);
  await pool.query("UPDATE products SET name='Renamed',active=0 WHERE id=@p1", [product.id]);
  expect((await adjust(2, 'abc')).body).toEqual(a.body);
  expect(await stock(product.id)).toBe(6);
  expect(await count('inventory_movements')).toBe(2);
  await adjust(1, 'bad key').expect(400);
  await adjust(1, 'abc', product.id, 'customer').expect(403);
});
test('different administrators can use the same key independently', async () => {
  await pool.query("UPDATE users SET role='admin' WHERE id=@p1", [ids.other]);
  await adjust(2, 'scope').expect(200);
  await adjust(3, 'scope', product.id, 'other').expect(200);
  expect(await stock(product.id)).toBe(10);
});
test('a rejected movement rolls back stock and leaves its key reusable', async () => {
  await pool.batch(
    "CREATE TRIGGER fail_receipt ON inventory_movements AFTER INSERT AS BEGIN THROW 50005,'receipt failure',1; END",
  );
  try {
    await adjust(2, 'retry').expect(500);
  } finally {
    await pool.batch('DROP TRIGGER fail_receipt');
  }
  expect(await count('inventory_movements')).toBe(0);
  expect(await stock(product.id)).toBe(5);
  await adjust(2, 'retry').expect(200);
  expect(await stock(product.id)).toBe(7);
});
test('admin ledger filters by actor, order, reason and time, with stable ties and private receipts', async () => {
  for (const path of [ledger(), reconciliation]) {
    await api('get', path).expect(403);
    await request(app)
      .get('/api' + path)
      .expect(401);
  }
  await adjust(1, 'history').expect(200);
  const order = (await buy(2).expect(201)).body;
  await api('post', `/orders/${order.id}/cancel`).expect(200);
  await pool.query("UPDATE inventory_movements SET created_at='2026-02-01T00:00:00.1234567'");
  const history = async (q) => (await api('get', ledger() + '?' + q, 'admin').expect(200)).body;
  const full = await history('');
  expect(full.data).toHaveLength(3);
  expect(full.data.some((row) => 'adjustment_result' in row || 'adjustment_key' in row)).toBe(
    false,
  );
  expect((await history('limit=2')).has_more).toBe(true);
  expect((await history('limit=2&page=2')).data).toEqual(full.data.slice(2));
  expect(
    (await history(`reason=SALE&order_id=${order.id}&actor_id=${ids.customer}`)).data,
  ).toMatchObject([{ quantity: -2 }]);
  expect((await history('to=2026-02-01T00:00:00.1234567Z')).data).toHaveLength(0);
  expect((await history('from=2026-02-01T00:00:00.1234567Z')).data).toHaveLength(3);
});
test('unknown openings, empty known balances, inactive stock and discrepancies stay distinct', async () => {
  const report = async (q) =>
    (await api('get', reconciliation + '?' + q, 'admin').expect(200)).body.data;
  await adjust(1, 'legacy').expect(200);
  expect(await report('product_id=' + product.id)).toMatchObject([
    {
      opening_stock: null,
      net_quantity: '1',
      expected_stock: null,
      difference: null,
      status: 'UNKNOWN',
    },
  ]);
  const newProduct = (
    await api('post', '/products', 'admin')
      .send({ name: 'New', category_id: category.id, price_cents: 100 })
      .expect(201)
  ).body;
  expect(await report('status=MATCH')).toMatchObject([
    { movement_count: 0, opening_stock: 0, expected_stock: '0', difference: '0' },
  ]);
  await adjust(10, 'opening', newProduct.id).expect(200);
  const order = (await buy(3, newProduct).expect(201)).body;
  expect(await report('status=MATCH')).toMatchObject([{ expected_stock: '7', stock: 7 }]);
  await api('post', `/orders/${order.id}/cancel`).expect(200);
  await pool.query('UPDATE products SET stock=8,active=0 WHERE id=@p1', [newProduct.id]);
  expect(await report('active=false&status=MISMATCH')).toMatchObject([
    { movement_count: 3, stock: 8, net_quantity: '10', expected_stock: '10', difference: '-2' },
  ]);
  expect(await stock(newProduct.id)).toBe(8);
});
test('concurrent reports see consistent balances during adjustments', async () => {
  await pool.query('UPDATE products SET opening_stock=stock');
  const results = await Promise.all([
    adjust(1, 'a'),
    adjust(-1, 'b'),
    ...Array.from({ length: 3 }, () => api('get', reconciliation, 'admin')),
  ]);
  for (const result of results) expect(result.status).toBe(200);
  for (const result of results.slice(2))
    expect(result.body.data.map((r) => r.status)).toEqual(['MATCH', 'MATCH']);
  expect(await stock(product.id)).toBe(5);
});
test('legacy history is returned unchanged with absent actors and missing or invalid times', async () => {
  const history = [{ status: 'PENDING' }, { status: 'CONFIRMED', at: 'invalid' }];
  const id = (await buy()).body.id;
  await pool.query("UPDATE orders SET history=@p1,status='CONFIRMED' WHERE id=@p2", [
    JSON.stringify(history),
    id,
  ]);
  expect((await api('get', '/orders/' + id + '/history')).body).toEqual(history);
  expect((await api('get', '/orders/' + id)).body.history).toEqual(history);
  expect((await api('get', '/orders')).body.data[0].history).toEqual(history);
});
test('date bounds preserve seven digits, reject empty/reversed intervals and unsupported report parameters', async () => {
  for (const path of [
    '/orders?from=2025-01-01T00:00:00.0000002Z&to=2025-01-01T00:00:00.0000001Z',
    '/orders?from=2025-01-01T01:00:00%2B01:00&to=2025-01-01T00:00:00Z',
    '/orders?from=0001-01-01T00:00:00%2B01:00',
    '/reports/revenue?to=2025-01-01T00:00:00.12345678Z',
    '/reports/low-stock?from=2025-01-01T00:00:00Z',
    '/reports/revenue?limit=2',
    '/reports/top-products?threshold=3',
  ])
    await api('get', path, 'admin').expect(400);
  await api(
    'get',
    '/orders?from=2025-01-01T00:00:00.0000001Z&to=2025-01-01T00:00:00.0000002Z',
  ).expect(200);
});
test('large totals stay exact and a second-line capacity failure undoes the first restoration', async () => {
  await pool.query('UPDATE products SET price_cents=100000000,stock=100');
  const sorted = [product.id, second.id].sort();
  const order = (
    await api('post', '/orders')
      .send({ items: sorted.map((product_id) => ({ product_id, quantity: 100 })) })
      .expect(201)
  ).body;
  expect(order.total_cents).toBe('20000000000');
  await pool.query('UPDATE products SET stock=1000000 WHERE id=@p1', [sorted[1]]);
  await api('post', '/orders/' + order.id + '/cancel').expect(409);
  expect(await stock(sorted[0])).toBe(0);
  expect(await count('inventory_movements')).toBe(2);
  expect((await api('get', '/orders/' + order.id)).body.status).toBe('PENDING');
});

test('cleanup retains expired ancestors until the entire family passes the grace period', async () => {
  const family = randomUUID();
  await pool.query(
    `
    INSERT INTO refresh_tokens(user_id,token_hash,family_id,expires_at,revoked_at) VALUES
      (@p1,REPLICATE('a',64),@p2,DATEADD(day,-10,SYSUTCDATETIME()),SYSUTCDATETIME()),
      (@p1,REPLICATE('b',64),@p2,DATEADD(day,1,SYSUTCDATETIME()),NULL),
      (@p1,REPLICATE('c',64),NEWID(),DATEADD(day,-10,SYSUTCDATETIME()),NULL),
      (@p1,REPLICATE('d',64),NEWID(),DATEADD(day,-1,SYSUTCDATETIME()),NULL)`,
    [ids.customer, family],
  );
  await promisify(execFile)(process.execPath, ['scripts/cleanup.js']);
  expect(await count('refresh_tokens')).toBe(3);
  expect(
    (await pool.query('SELECT id FROM refresh_tokens WHERE family_id=@p1', [family])).rows,
  ).toHaveLength(2);
});

if (process.env.TEST_COMPOSE_API === 'true') {
  test('two API processes share adjustment and order locks with restricted Compose credentials', async () => {
    const remote = (path, role, key, body) =>
      request('http://127.0.0.1:3000')
        .post('/api' + path)
        .set('Authorization', 'Bearer ' + token(role))
        .set('Idempotency-Key', key)
        .send(body);
    const adjustments = await Promise.all([
      adjust(2, 'cross'),
      remote('/products/' + product.id + '/inventory', 'admin', 'cross', { quantity: 2 }),
    ]);
    expect(adjustments.map((r) => r.status)).toEqual([200, 200]);
    expect(adjustments[0].body).toEqual(adjustments[1].body);
    const payload = { items: [{ product_id: product.id, quantity: 3 }] };
    const orders = await Promise.all([
      api('post', '/orders').set('Idempotency-Key', 'cross').send(payload),
      remote('/orders', 'customer', 'cross', payload),
    ]);
    expect(orders.map((r) => r.status)).toEqual([201, 201]);
    expect(orders[0].body.id).toBe(orders[1].body.id);
    expect(await stock(product.id)).toBe(4);
    expect(await count('inventory_movements')).toBe(2);
    await request('http://127.0.0.1:3000')
      .get('/api' + reconciliation)
      .set('Authorization', 'Bearer ' + token('admin'))
      .expect(200);
  });
  test('runtime cannot change schema, grant roles, alter receipts or delete stock', async () => {
    const result = await pool.batch(`
    EXECUTE AS LOGIN='orders_app';
    SELECT IS_SRVROLEMEMBER('sysadmin') AS elevated,
      HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CREATE TABLE') AS ddl,
      HAS_PERMS_BY_NAME('dbo.users','OBJECT','UPDATE','role','COLUMN') AS change_role,
      HAS_PERMS_BY_NAME('dbo.inventory_movements','OBJECT','UPDATE') AS edit,
      HAS_PERMS_BY_NAME('dbo.products','OBJECT','DELETE') AS remove_stock;
    REVERT;`);
    expect(result.recordset[0]).toEqual({
      elevated: 0,
      ddl: 0,
      change_role: 0,
      edit: 0,
      remove_stock: 0,
    });
  });
}

test('concurrent conflicting adjustments commit only the winning payload', async () => {
  const pair = await Promise.all([adjust(1, 'contest'), adjust(2, 'contest')]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = pair.find((r) => r.status === 200);
  expect(pair.find((r) => r.status === 409).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await count('inventory_movements')).toBe(1);
  expect(await stock(product.id)).toBe(winner.body.stock);
  await expect(
    pool.query(`
    INSERT INTO inventory_movements(product_id,actor_id,quantity,reason,adjustment_key,adjustment_result)
    SELECT product_id,actor_id,quantity,reason,adjustment_key,adjustment_result FROM inventory_movements`),
  ).rejects.toMatchObject({ number: 2601 });
});
test('health becomes unavailable when a required migration record is missing', async () => {
  const name = '003_inventory_ledger.sql';
  await pool.query('DELETE FROM schema_migrations WHERE name=@p1', [name]);
  try {
    await request(app).get('/health').expect(503, { status: 'unavailable' });
  } finally {
    await pool.query('INSERT INTO schema_migrations(name) VALUES(@p1)', [name]);
  }
  await request(app).get('/health').expect(200);
});
