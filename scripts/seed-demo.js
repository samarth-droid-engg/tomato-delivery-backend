// Creates the demo logins listed in README.md. Safe to run again.
// Usage: node scripts/seed-demo.js [baseUrl]
const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const password = 'DemoPass#2026';
const location = { lat: 28.6692, lng: 77.4538 };

for (const role of ['customer', 'restaurant', 'rider']) {
  const email = `demo.${role}@tomato.test`;
  const post = (path, body) => fetch(BASE + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let res = await post('/api/auth/register', {
    role, name: `Demo ${role}`, email, password, ...(role === 'restaurant' && { location }),
  });
  if (res.status === 409) res = await post('/api/auth/login', { email, password });
  if (!res.ok) {
    console.error(role, res.status, await res.text());
    process.exitCode = 1;
    continue;
  }
  const { id } = await res.json();
  console.log(`${role.padEnd(10)} ${email}  id=${id}`);
}
