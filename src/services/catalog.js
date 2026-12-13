import { balances } from '../repositories/inventory.js';
import { transaction, lockTransaction } from '../db.js';
import { AppError, requireFound } from '../errors.js';
import { productColumns } from '../repositories/catalog.js';

export async function adjustStock(id, quantity, actor, key) {
  return transaction(async (db) => {
    if (key) {
      await lockTransaction(db, `orders:adjustment:${actor}:${key}`);
      const previous = (
        await db.query(
          `
        SELECT product_id, quantity, adjustment_result
        FROM inventory_movements
        WHERE actor_id=@p1 AND adjustment_key=CONVERT(varchar(128),@p2)`,
          [actor, key],
        )
      ).rows[0];
      if (previous) {
        if (previous.product_id !== id || previous.quantity !== quantity)
          throw new AppError(
            409,
            'Key already used for a different adjustment',
            'IDEMPOTENCY_CONFLICT',
          );
        return JSON.parse(previous.adjustment_result);
      }
    }
    const product = requireFound(
      (await db.query('SELECT stock FROM products WITH (UPDLOCK) WHERE id=@p1', [id])).rows[0],
    );
    if (product.stock + quantity < 0 || product.stock + quantity > 1000000)
      throw new AppError(409, 'Stock would be outside allowed bounds', 'STOCK_CONFLICT');
    const updated = (
      await db.query(
        `
      UPDATE products SET stock=stock+@p1
      OUTPUT ${productColumns('inserted')} WHERE id=@p2`,
        [quantity, id],
      )
    ).rows[0];
    await db.query(
      `
      INSERT INTO inventory_movements(product_id,actor_id,quantity,reason,adjustment_key,adjustment_result)
      VALUES(@p1,@p2,@p3,'ADJUSTMENT',@p4,@p5)`,
      [id, actor, quantity, key ?? null, key ? JSON.stringify(updated) : null],
    );
    return updated;
  });
}

export function reconcile(q) {
  return transaction(async (db) => {
    // Acquire the shared table lock before reading either side, independent of join order.
    // Every stock writer must update products before inserting its movement.
    await db.query('SELECT TOP (1) id FROM products WITH (TABLOCK,HOLDLOCK)');
    return balances(db, q);
  });
}
