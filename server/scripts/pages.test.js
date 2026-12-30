// Checks the Help and Terms routes without contacting Supabase, because a real
// save would change the pages visitors see. Run: npm run test:pages
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SECRET_KEY ||= 'test-secret';
process.env.SUPABASE_PUBLISHABLE_KEY ||= 'test-publishable';
process.env.NODE_ENV = 'test';
const { supabase } = await import('../src/supabase.js');
const { default: app } = await import('../src/app.js');

const pages = [
  { id: 'page-1', slug: 'help', sections: [], updated_by: null, updated_at: null },
  { id: 'page-2', slug: 'terms', sections: [], updated_by: null, updated_at: null },
];
const auditRows = [];
let role = 'admin';
let aal = 'aal2';
let broken = false;
supabase.auth.getClaims = async () => ({ data: { claims: { sub: 'user-1', email: 'admin@example.com', aal } }, error: null });
supabase.from = (table) => {
  let slug;
  let patch;
  return {
    select() { return this; },
    update(values) { patch = values; return this; },
    eq(column, value) { if (column === 'slug') slug = value; return this; },
    async insert(row) { assert.equal(table, 'audit_log'); auditRows.push(row); return { error: null }; },
    async maybeSingle() {
      if (table === 'profiles') return { data: { id: 'user-1', role, username: 'admin', email: 'admin@example.com' }, error: null };
      if (broken) return { data: null, error: new Error('missing table') };
      const page = pages.find((p) => p.slug === slug);
      if (page && patch) Object.assign(page, patch);
      return { data: page ? { ...page } : null, error: null };
    },
  };
};

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
async function call(method, path, body, token = 'token') {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}
let failures = 0;
async function check(name, fn) {
  try { await fn(); process.stdout.write(`PASS ${name}\n`); } catch (error) { failures += 1; process.stdout.write(`FAIL ${name}: ${error.message}\n`); }
}
const good = { sections: [{ title: '  How do   I give? ', body: ' Pick a project.\r\n\r\nThen pledge. ' }] };

await check('an unwritten page is empty, not missing', async () => {
  assert.deepEqual(await call('GET', '/public/pages/help', undefined, null), { status: 200, json: { data: { slug: 'help', sections: [], updatedAt: null } } });
});
await check('an unknown page is 404', async () => {
  assert.equal((await call('GET', '/public/pages/about', undefined, null)).status, 404);
  assert.equal((await call('PUT', '/admin/pages/about', good)).status, 404);
});
await check('an admin save is tidied, public and in the audit log', async () => {
  const saved = await call('PUT', '/admin/pages/help', good);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.data.sections, [{ title: 'How do I give?', body: 'Pick a project.\n\nThen pledge.' }]);
  const shown = await call('GET', '/public/pages/help', undefined, null);
  assert.deepEqual(shown.json, saved.json);
  assert.ok(shown.json.data.updatedAt);
  assert.deepEqual(Object.keys(shown.json.data), ['slug', 'sections', 'updatedAt']);
  assert.equal(auditRows.length, 1);
  assert.deepEqual([auditRows[0].target_id, auditRows[0].details], ['page-1', { slug: 'help', previous: [] }]);
  assert.deepEqual(pages[1].sections, []);
});
await check('the audit log keeps the text a save replaces', async () => {
  await call('PUT', '/admin/pages/help', { sections: [] });
  assert.equal(auditRows[1].details.previous[0].title, 'How do I give?');
});
await check('bad input is refused and saves nothing', async () => {
  const before = structuredClone(pages);
  for (const body of [
    {}, { sections: 'text' }, { sections: [null] }, { sections: [{ title: 'No text', body: ' ' }] }, { sections: [{ title: '', body: 'No title' }] },
    { sections: [{ title: 'x'.repeat(151), body: 'a' }] }, { sections: [{ title: 'a', body: 'x'.repeat(5001) }] },
    { sections: Array.from({ length: 61 }, () => ({ title: 'a', body: 'b' })) },
  ]) assert.equal((await call('PUT', '/admin/pages/help', body)).status, 400);
  assert.deepEqual(pages, before);
});
await check('only an admin past the second step can save', async () => {
  assert.equal((await call('PUT', '/admin/pages/help', good, null)).status, 401);
  aal = 'aal1';
  assert.equal((await call('PUT', '/admin/pages/help', good)).status, 403);
  aal = 'aal2'; role = 'school';
  assert.equal((await call('PUT', '/admin/pages/help', good)).status, 403);
  role = 'admin';
});
await check('a database error is a 500', async () => {
  broken = true;
  assert.equal((await call('GET', '/public/pages/help', undefined, null)).status, 500);
  assert.equal((await call('PUT', '/admin/pages/help', good)).status, 500);
  broken = false;
});

await new Promise((resolve) => server.close(resolve));
process.exitCode = failures ? 1 : 0;
