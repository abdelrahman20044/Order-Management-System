import { createHash } from 'node:crypto';
import { transaction, lockTransaction } from '../db.js';
import { AppError, requireFound } from '../errors.js';
import { get, authorize, publicOrder } from '../repositories/orders.js';
export const transitions = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['SHIPPED', 'CANCELLED'],
  SHIPPED: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
export async function create(items, user, idempotencyKey, existingTransaction) {
  const work = async (db) => {
    const sorted = items
      .map((i) => ({ product_id: i.product_id.toLowerCase(), quantity: i.quantity }))
      .sort((a, b) => a.product_id.localeCompare(b.product_id));
    const requestHash = idempotencyKey
      ? createHash('sha256').update(JSON.stringify(sorted)).digest('hex')
      : null;
    if (idempotencyKey) {
      await lockTransaction(db, `orders:idempotency:${user.id}:${idempotencyKey}`);
      const previous = (
        await db.query(
          'SELECT id,request_hash FROM orders WHERE user_id=@p1 AND idempotency_key=CONVERT(varchar(128),@p2)',
          [user.id, idempotencyKey],
        )
      ).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash)
          throw new AppError(
            409,
            'Idempotency key was used for a different order',
            'IDEMPOTENCY_CONFLICT',
          );
        return get(previous.id, user, db);
      }
    }
    // Point reads acquire update locks in the same order used by cancellation.
    const products = new Map();
    for (const item of sorted) {
      const { rows } = await db.query(
        'SELECT p.*,c.active AS category_active FROM products p WITH (UPDLOCK) JOIN categories c ON c.id=p.category_id WHERE p.id=@p1',
        [item.product_id],
      );
      if (rows[0]) products.set(item.product_id, rows[0]);
    }
    if (products.size !== sorted.length)
      throw new AppError(404, 'One or more products do not exist', 'NOT_FOUND');
    let total = 0;
    for (const item of sorted) {
      const p = products.get(item.product_id);
      if (!p.active || !p.category_active || p.stock < item.quantity)
        throw new AppError(409, 'Product unavailable or insufficient stock', 'STOCK_CONFLICT');
      total += p.price_cents * item.quantity;
    }
    const order = (
      await db.query(
        `DECLARE @at datetime2(3) = SYSUTCDATETIME();
         DECLARE @history nvarchar(max) =
           (SELECT 'PENDING' AS status, CONCAT(CONVERT(varchar(23),@at,126),'Z') AS [at],
            @p1 AS actor_id FOR JSON PATH);
         INSERT INTO orders(user_id,total_cents,idempotency_key,request_hash,history)
           OUTPUT inserted.* VALUES(@p1,@p2,@p3,@p4,@history);`,
        [user.id, total, idempotencyKey ?? null, requestHash],
      )
    ).rows[0];
    // Return inserted snapshots directly. Re-reading a small order_items table can
    // scan unrelated uncommitted rows and deadlock concurrent creators.
    const lines = [];
    for (const item of sorted) {
      const p = products.get(item.product_id);
      // Keep the same per-product lock and write order with one round trip per line.
      const line = await db.query(
        `
        UPDATE products SET stock=stock-@p1 WHERE id=@p2;
        INSERT INTO order_items(order_id,product_id,product_name,quantity,unit_price_cents)
        OUTPUT inserted.product_id,inserted.product_name,inserted.quantity,inserted.unit_price_cents
        VALUES(@p3,@p2,@p4,@p1,@p5);
        INSERT INTO inventory_movements(product_id,order_id,actor_id,quantity,reason)
        VALUES(@p2,@p3,@p6,-@p1,'SALE');`,
        [item.quantity, p.id, order.id, p.name, p.price_cents, user.id],
      );
      lines.push(line.rows[0]);
    }
    return { ...publicOrder(order), items: lines };
  };
  return existingTransaction ? work(existingTransaction) : transaction(work);
}
export async function changeStatus(id, next, user, existingTransaction) {
  const work = async (db) => {
    const order = requireFound(
      (await db.query('SELECT * FROM orders WITH (UPDLOCK) WHERE id=@p1', [id])).rows[0],
      'Order not found',
    );
    authorize(order, user);
    if (user.role !== 'admin' && next !== 'CANCELLED')
      throw new AppError(403, 'Admin access required', 'FORBIDDEN');
    if (!transitions[order.status].includes(next))
      throw new AppError(409, `Cannot transition ${order.status} to ${next}`, 'INVALID_TRANSITION');
    if (next === 'CANCELLED') {
      const items = (await db.query('SELECT * FROM order_items WHERE order_id=@p1', [id])).rows;
      items.sort((a, b) => a.product_id.localeCompare(b.product_id));
      for (const item of items) {
        const updated = await db.query(
          'UPDATE products SET stock=stock+@p1 OUTPUT inserted.id WHERE id=@p2 AND stock+@p1<=1000000',
          [item.quantity, item.product_id],
        );
        if (!updated.rows.length)
          throw new AppError(
            409,
            'Stock capacity exceeded; adjust inventory before cancellation',
            'STOCK_CONFLICT',
          );
        await db.query(
          "INSERT INTO inventory_movements(product_id,order_id,actor_id,quantity,reason) VALUES(@p1,@p2,@p3,@p4,'CANCELLATION')",
          [item.product_id, id, user.id, item.quantity],
        );
      }
    }
    await db.query(
      `DECLARE @at datetime2(3) = SYSUTCDATETIME();
       DECLARE @event nvarchar(max) =
         (SELECT @p1 AS status, CONCAT(CONVERT(varchar(23),@at,126),'Z') AS [at],
          @p3 AS actor_id FOR JSON PATH, WITHOUT_ARRAY_WRAPPER);
       UPDATE orders SET status=@p1, updated_at=@at,
          delivered_at=CASE WHEN @p1='DELIVERED' THEN @at ELSE delivered_at END,
          history=JSON_MODIFY(history,'append $',JSON_QUERY(@event))
       WHERE id=@p2;`,
      [next, id, user.id],
    );
    return get(id, user, db);
  };
  return existingTransaction ? work(existingTransaction) : transaction(work);
}
