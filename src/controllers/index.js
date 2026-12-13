import { AppError } from '../errors.js';
import { config } from '../config.js';
import * as auth from '../services/auth.js';
// Controllers own HTTP/cookie details. Services own transactions; repositories own SQL.
const cookieOptions = {
  httpOnly: true,
  secure: config.NODE_ENV === 'production',
  sameSite: 'strict',
  path: '/api/auth',
  maxAge: 7 * 24 * 60 * 60 * 1000,
};
export const respond =
  (fn, status = 200) =>
  async (req, res) =>
    res.status(status).json(await fn(req));
function tokens(res, result) {
  res.cookie('refresh_token', result.refresh, cookieOptions);
  return res.json({
    user: result.user,
    accessToken: result.accessToken,
    tokenType: 'Bearer',
    expiresIn: 900,
  });
}
export const login = async (req, res) => tokens(res, await auth.login(req.validated.body));
async function withRefreshCookie(req, res, operation) {
  try {
    return await operation(req.cookies.refresh_token);
  } catch (error) {
    if (error instanceof AppError && error.status === 401)
      res.clearCookie('refresh_token', cookieOptions);
    throw error;
  }
}
export const refresh = async (req, res) =>
  tokens(res, await withRefreshCookie(req, res, auth.rotate));
export const logout = async (req, res) => {
  await withRefreshCookie(req, res, auth.logout);
  res.clearCookie('refresh_token', cookieOptions);
  res.status(204).end();
};
