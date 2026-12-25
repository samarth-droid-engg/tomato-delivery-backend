import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { fail } from './errors.js';

const derive = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derive(password, salt, 64)).toString('hex')}`;
}
export async function checkPassword(password, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await derive(password, salt, 64), Buffer.from(hash, 'hex'));
}

export const issueToken = (u) => jwt.sign({ sub: u.id, role: u.role }, config.jwtSecret, { expiresIn: '12h' });

export function readToken(req) {
  const token = req.headers.authorization?.replace(/^Bearer /i, '') ?? req.query?.token;
  if (!token) return null;
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    return { id: p.sub, role: p.role };
  } catch {
    return null;
  }
}

/** preHandler: requires a valid token and, optionally, one of the roles. */
export const allow = (...roles) => async (req) => {
  if (!req.user) throw fail(401, 'UNAUTHENTICATED', 'Valid bearer token required');
  if (roles.length && !roles.includes(req.user.role)) throw fail(403, 'FORBIDDEN', 'Not allowed for your role');
};
