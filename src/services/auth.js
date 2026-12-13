import { randomBytes, createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { pool, transaction, lockTransaction } from '../db.js';
import * as users from '../repositories/users.js';
import { AppError } from '../errors.js';
export const hashToken = (t) => createHash('sha256').update(t).digest('hex');
const invalid = () => new AppError(401, 'Invalid or expired credentials', 'UNAUTHORIZED');
// A fixed cost-equivalent hash reduces obvious unknown-account timing differences.
const dummyHash = await bcrypt.hash(randomBytes(32).toString('hex'), 12);
const accessToken = (user) =>
  jwt.sign({}, config.JWT_SECRET, {
    subject: user.id,
    expiresIn: '15m',
    issuer: 'orders-api',
    audience: 'orders-client',
    algorithm: 'HS256',
  });
async function issue(db, user, family = randomUUID()) {
  const refresh = randomBytes(48).toString('base64url');
  await db.query(
    'INSERT INTO refresh_tokens(user_id,token_hash,family_id,expires_at) VALUES(@p1,@p2,@p3,DATEADD(day,7,SYSUTCDATETIME()))',
    [user.id, hashToken(refresh), family],
  );
  return { user, accessToken: accessToken(user), refresh };
}
export async function register(input) {
  const passwordHash = await bcrypt.hash(input.password, 12);
  return users.insert({ ...input, passwordHash });
}
export async function login({ email, password }) {
  const user = await users.byEmail(email);
  const valid = await bcrypt.compare(password, user?.password_hash ?? dummyHash);
  if (!user || !valid) throw invalid();
  return issue(pool, await users.publicUser(user.id));
}
async function lockFamily(db, digest) {
  const { rows } = await db.query(
    'SELECT family_id FROM refresh_tokens WHERE token_hash=CONVERT(char(64),@p1)',
    [digest],
  );
  const family = rows[0]?.family_id;
  if (family) await lockTransaction(db, `orders:refresh:${family.toLowerCase()}`);
  return family;
}

async function revokeFamily(db, family) {
  await db.query(
    'UPDATE refresh_tokens SET revoked_at=SYSUTCDATETIME() WHERE family_id=@p1 AND revoked_at IS NULL',
    [family],
  );
}

export async function rotate(token) {
  validateToken(token);
  const digest = hashToken(token);
  const result = await transaction(async (db) => {
    const family = await lockFamily(db, digest);
    if (!family) return null;
    const { rows } = await db.query(
      'SELECT id,user_id,revoked_at,CASE WHEN expires_at<=SYSUTCDATETIME() THEN 1 ELSE 0 END AS expired FROM refresh_tokens WHERE token_hash=CONVERT(char(64),@p1)',
      [digest],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.revoked_at || row.expired) {
      await revokeFamily(db, family);
      return null; // Commit family revocation before rejecting replay.
    }
    await db.query('UPDATE refresh_tokens SET revoked_at=SYSUTCDATETIME() WHERE id=@p1', [row.id]);
    return issue(db, await users.publicUser(row.user_id, db), family);
  });
  if (!result) throw invalid();
  return result;
}

export async function logout(token) {
  if (token === undefined) return;
  validateToken(token);
  await transaction(async (db) => {
    const family = await lockFamily(db, hashToken(token));
    if (family) await revokeFamily(db, family);
  });
}

function validateToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{64}$/.test(token)) throw invalid();
}
