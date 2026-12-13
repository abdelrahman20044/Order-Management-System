import sql from 'mssql';
import { config } from './config.js';

function executor(connection) {
  return {
    async query(statement, parameters = []) {
      const request = connection.request();
      for (const [index, value] of parameters.entries()) {
        const name = `p${index + 1}`;
        if (Number.isInteger(value) && (value > 2147483647 || value < -2147483648))
          request.input(name, sql.BigInt, value);
        else request.input(name, value);
      }
      const { recordset = [], rowsAffected } = await request.query(statement);
      // SQL Server drivers may format UUIDs in uppercase. The API uses lowercase UUIDs.
      const identifiers = Object.values(recordset.columns ?? {})
        .filter((column) => column.type === sql.UniqueIdentifier)
        .map((column) => column.name);
      for (const row of recordset)
        for (const identifier of identifiers)
          if (row[identifier]) row[identifier] = row[identifier].toLowerCase();
      return { rows: recordset, rowsAffected };
    },
    batch: (statement) => connection.request().batch(statement),
  };
}

export function createPool(database = config.DB_NAME) {
  const connection = new sql.ConnectionPool({
    server: config.DB_HOST,
    port: config.DB_PORT,
    database,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    pool: { max: 10 },
    connectionTimeout: 5000,
    requestTimeout: 15000,
    options: {
      encrypt: true,
      trustServerCertificate: config.DB_TRUST_SERVER_CERTIFICATE,
      abortTransactionOnError: true,
      useUTC: true,
    },
  });
  return {
    on: (...args) => connection.on(...args),
    async query(...args) {
      await connection.connect();
      return executor(connection).query(...args);
    },
    async batch(statement) {
      await connection.connect();
      return executor(connection).batch(statement);
    },
    end: () => connection.close(),
    async transaction(fn) {
      await connection.connect();
      const tx = connection.transaction();
      let rolledBack = false;
      tx.on('rollback', () => {
        rolledBack = true;
      });
      await tx.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
      try {
        const result = await fn(executor(tx));
        await tx.commit();
        return result;
      } catch (error) {
        if (!rolledBack) {
          try {
            await tx.rollback();
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'SQL Server transaction rollback failed',
              { cause: rollbackError },
            );
          }
        }
        throw error;
      }
    },
  };
}

export const pool = createPool();
export const transaction = pool.transaction;

export async function lockTransaction(db, resource) {
  await db.query(
    `DECLARE @result int;
     EXEC @result = sys.sp_getapplock
       @Resource = @p1, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;
     IF @result < 0 THROW 50001, 'Could not acquire transaction application lock', 1;`,
    [resource],
  );
}
