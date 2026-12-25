import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, pool, query } from './db.js';
import { closeRedis } from './redis.js';
import { queue } from './dispatch/queue.js';
import { startWorker } from './dispatch/worker.js';
import { hashPassword } from './auth.js';

await migrate();
if (config.adminEmail && config.adminPassword) {
  await query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',lower($1),$2) ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [config.adminEmail, await hashPassword(config.adminPassword)],
  );
}
const app = await buildApp();
const stopWorker = config.runWorker ? startWorker(app.log) : async () => {};
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`Tomato Live on :${config.port}  docs at /docs`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    setTimeout(() => process.exit(0), 5000).unref(); // open SSE streams must not block shutdown
    await stopWorker();
    await app.close();
    await queue.close();
    await pool.end();
    await closeRedis();
    process.exit(0);
  });
}
