import { pool } from '../src/db.js';
try {
  // Keep even expired ancestors while descendants could still be presented.
  const { rowsAffected } = await pool.query(`
    DELETE FROM refresh_tokens
    WHERE family_id IN (
      SELECT family_id FROM refresh_tokens
      GROUP BY family_id
      HAVING MAX(expires_at)<DATEADD(day,-7,SYSUTCDATETIME())
    )`);
  console.log('Expired refresh rows removed', rowsAffected[0]);
} finally {
  await pool.end();
}
