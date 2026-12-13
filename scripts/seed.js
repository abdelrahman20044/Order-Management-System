import { password as passwordSchema } from '../src/validation.js';
import bcrypt from 'bcrypt';
import { pool, transaction, lockTransaction } from '../src/db.js';
import { config } from '../src/config.js';
import { create, changeStatus } from '../src/services/orders.js';
if (config.NODE_ENV === 'production') throw new Error('Development seed is disabled in production');
const password = process.env.SEED_PASSWORD;
if (!passwordSchema.safeParse(password).success)
  throw new Error('SEED_PASSWORD requires at least 12 characters and at most 72 UTF-8 bytes');
try {
  const seeded = await transaction(async (db) => {
    await lockTransaction(db, 'orders:development-seed');
    // Skip rather than overwriting user data on subsequent runs.
    if ((await db.query('SELECT TOP (1) 1 FROM users')).rows.length) return null;
    const hash = await bcrypt.hash(password, 12);
    const users = (
      await db.query(
        "INSERT INTO users(name,email,password_hash,role) OUTPUT inserted.id,inserted.role,inserted.email VALUES('Store Admin','admin@example.com',@p1,'admin'),('Maya Hassan','maya@example.com',@p1,'customer'),('Omar Ali','omar@example.com',@p1,'customer')",
        [hash],
      )
    ).rows;
    const admin = users.find(({ role }) => role === 'admin');
    const customers = ['maya@example.com', 'omar@example.com'].map((email) =>
      users.find((user) => user.email === email),
    );
    const categories = (
      await db.query(
        "INSERT INTO categories(name) OUTPUT inserted.id,inserted.name VALUES('Electronics'),('Office'),('Home')",
      )
    ).rows;
    const categoryIds = Object.fromEntries(categories.map(({ id, name }) => [name, id]));
    const products = [];
    for (const [category, name, price, stock] of [
      ['Electronics', 'USB-C Dock', 7900, 30],
      ['Electronics', 'Wireless Mouse', 2500, 50],
      ['Office', 'Notebook Set', 1200, 80],
      ['Office', 'Desk Lamp', 3900, 20],
      ['Home', 'Insulated Bottle', 2200, 8],
    ]) {
      const p = (
        await db.query(
          'INSERT INTO products(category_id,name,description,price_cents,stock,opening_stock) OUTPUT inserted.id VALUES(@p1,@p2,@p3,@p4,@p5,0)',
          [
            categoryIds[category],
            name,
            `Quality ${name.toLowerCase()} for everyday use`,
            price,
            stock,
          ],
        )
      ).rows[0];
      products.push(p);
      await db.query(
        "INSERT INTO inventory_movements(product_id,actor_id,quantity,reason) VALUES(@p1,@p2,@p3,'ADJUSTMENT')",
        [p.id, admin.id, stock],
      );
    }
    for (let i = 0; i < 4; i++) {
      const o = await create(
        [{ product_id: products[i].id, quantity: i + 1 }],
        customers[i % 2],
        undefined,
        db,
      );
      if (i < 2)
        for (const state of ['CONFIRMED', 'SHIPPED', 'DELIVERED'])
          await changeStatus(o.id, state, admin, db);
      if (i === 2) await changeStatus(o.id, 'CANCELLED', admin, db);
    }
    return true;
  });
  if (seeded) {
    console.log('Seeded 3 users, 3 categories, 5 products and 4 orders.');
  } else console.log('Seed skipped: users already exist.');
} finally {
  await pool.end();
}
