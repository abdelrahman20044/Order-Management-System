import { pool } from '../src/db.js';
import { config } from '../src/config.js';

// Dedicated local SQL Server instance only. Never rotate an existing login implicitly.
const password = process.env.DB_APP_PASSWORD;
if (!password || password.length < 16 || password.length > 128 || password === config.DB_PASSWORD)
  throw new Error('Set a separate DB_APP_PASSWORD (16 to 128 characters)');
try {
  await pool.query(
    `
    IF SUSER_ID('orders_app') IS NULL
    BEGIN
      DECLARE @sql nvarchar(512)=N'CREATE LOGIN orders_app WITH PASSWORD='+QUOTENAME(@p1,CHAR(39))+N', CHECK_POLICY=ON';
      EXEC sys.sp_executesql @sql;
    END
    IF IS_SRVROLEMEMBER('sysadmin','orders_app')<>0
      THROW 50010, 'Runtime login must not be sysadmin', 1;
    IF USER_ID('orders_app') IS NULL CREATE USER orders_app FOR LOGIN orders_app;
    IF DATABASE_PRINCIPAL_ID('orders_runtime') IS NULL CREATE ROLE orders_runtime;
    IF IS_ROLEMEMBER('orders_runtime','orders_app')=0 ALTER ROLE orders_runtime ADD MEMBER orders_app;

    GRANT SELECT ON dbo.schema_migrations TO orders_runtime;
    GRANT SELECT,INSERT ON dbo.users TO orders_runtime;
    GRANT SELECT,INSERT ON dbo.inventory_movements TO orders_runtime;
    GRANT SELECT,INSERT ON dbo.order_items TO orders_runtime;
    GRANT SELECT,INSERT,UPDATE ON dbo.categories TO orders_runtime;
    GRANT SELECT,INSERT ON dbo.products TO orders_runtime;
    GRANT UPDATE ON dbo.products (category_id,name,description,price_cents,stock,active) TO orders_runtime;
    GRANT SELECT,INSERT ON dbo.orders TO orders_runtime;
    GRANT UPDATE ON dbo.orders (status,updated_at,delivered_at,history) TO orders_runtime;
    GRANT SELECT,INSERT ON dbo.refresh_tokens TO orders_runtime;
    GRANT UPDATE ON dbo.refresh_tokens (revoked_at) TO orders_runtime;
  `,
    [password],
  );
} finally {
  await pool.end();
}
