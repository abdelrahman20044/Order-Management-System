import { readFile, readdir } from 'node:fs/promises';
import { pool, lockTransaction } from '../src/db.js';

const directory = new URL('../db/migrations/', import.meta.url);
try {
  const applied = await pool.transaction(async (db) => {
    await lockTransaction(db, 'orders:schema-migrations');
    await db.batch(`
      IF OBJECT_ID(N'dbo.schema_migrations', N'U') IS NULL
        CREATE TABLE dbo.schema_migrations (
          name nvarchar(255) PRIMARY KEY,
          applied_at datetime2(7) NOT NULL DEFAULT SYSUTCDATETIME()
        );
    `);
    const names = [];
    for (const name of (await readdir(directory)).filter((n) => n.endsWith('.sql')).sort()) {
      if ((await db.query('SELECT 1 FROM schema_migrations WHERE name=@p1', [name])).rows.length)
        continue;
      const script = await readFile(new URL(name, directory), 'utf8');
      for (const batch of script.split(/^\s*GO\s*$/im)) await db.batch(batch);
      await db.query('INSERT INTO schema_migrations(name) VALUES(@p1)', [name]);
      names.push(name);
    }
    return names;
  });
  for (const name of applied) console.log(`Applied ${name}`);
} finally {
  await pool.end();
}
