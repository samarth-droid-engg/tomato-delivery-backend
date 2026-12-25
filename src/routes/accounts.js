import { one, query } from '../db.js';
import { config } from '../config.js';
import { fail } from '../errors.js';
import { hashPassword, checkPassword, issueToken } from '../auth.js';
import { point } from './schemas.js';

const strictLimit = { rateLimit: { max: 20, timeWindow: '1 minute' } };
const email = { type: 'string', format: 'email', maxLength: 200 };
const password = { type: 'string', minLength: 8, maxLength: 100 };
const count = { type: 'integer', minimum: 0, maximum: 1000, default: 0 };

export default async function accounts(app) {
  app.post('/api/auth/register', {
    config: strictLimit,
    schema: { tags: ['auth'], body: {
      type: 'object', required: ['role', 'name', 'email', 'password'],
      properties: { role: { enum: ['customer', 'restaurant', 'rider'] }, name: { type: 'string', minLength: 1, maxLength: 100 },
        email, password, location: point },
    } },
  }, async (req, reply) => {
    const b = req.body;
    if (b.role === 'restaurant' && !b.location) throw fail(400, 'VALIDATION_ERROR', 'Restaurants need a location');
    const user = await one(
      `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,lower($3),$4,$5,$6)
       ON CONFLICT (email) DO NOTHING RETURNING id, role`,
      [b.role, b.name, b.email, await hashPassword(b.password), b.location?.lat, b.location?.lng],
    );
    if (!user) throw fail(409, 'EMAIL_TAKEN', 'Email already registered');
    return reply.code(201).send({ ...user, token: issueToken(user) });
  });

  app.post('/api/auth/login', {
    config: strictLimit,
    schema: { tags: ['auth'], body: { type: 'object', required: ['email', 'password'], properties: { email, password } } },
  }, async (req) => {
    const user = await one('SELECT id, role, password_hash FROM users WHERE email = lower($1)', [req.body.email]);
    if (!user || !(await checkPassword(req.body.password, user.password_hash))) {
      throw fail(401, 'BAD_CREDENTIALS', 'Wrong email or password');
    }
    return { id: user.id, role: user.role, token: issueToken(user) };
  });

  if (!config.evalMode) return;

  app.post('/api/eval/actors', {
    config: { rateLimit: false },
    schema: { tags: ['eval'], body: {
      type: 'object', required: ['near'],
      properties: { riders: count, restaurants: count, customers: count, near: point,
        rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 } },
    } },
  }, async (req) => {
    const { near, rider_capacity: capacity } = req.body;
    const make = async (role, n) => {
      const jitter = role === 'restaurant' ? 0.004 : 0;
      const { rows } = await query(
        `INSERT INTO users (role, name, lat, lng, capacity)
         SELECT $1, $1 || ' ' || g, $3 + (random() - 0.5) * $5, $4 + (random() - 0.5) * $5, $6
           FROM generate_series(1, $2) g RETURNING id, role, capacity`,
        [role, n, near.lat, near.lng, jitter, capacity],
      );
      return rows.map((u) => ({ id: u.id, token: issueToken(u), ...(role === 'rider' && { capacity: u.capacity }) }));
    };
    return {
      riders: await make('rider', req.body.riders),
      restaurants: await make('restaurant', req.body.restaurants),
      customers: await make('customer', req.body.customers),
    };
  });
}
