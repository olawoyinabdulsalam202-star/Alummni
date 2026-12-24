// Checks the sign-in middleware without contacting Supabase: requireUser
// records the session's assurance level, and requireMfa lets only aal2
// sessions through to the admin routes. Run: npm run test:auth
import assert from 'node:assert/strict';
import { totp } from './totp.js';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SECRET_KEY ||= 'test-secret';
const { supabase } = await import('../src/supabase.js');
const { requireUser, requireRole, requireMfa } = await import('../src/middleware/auth.js');

let claims = null;
supabase.auth.getClaims = async () => (claims ? { data: { claims }, error: null } : { data: null, error: new Error('bad token') });
supabase.from = () => ({
  select() { return this; },
  eq() { return this; },
  async maybeSingle() { return { data: { id: 'user-1', role: 'admin', username: 'admin', email: 'admin@example.com' }, error: null }; },
});

async function run(middleware, req) {
  let status = 200;
  let body = null;
  let passed = false;
  const res = { status(code) { status = code; return this; }, json(value) { body = value; return this; } };
  await middleware(req, res, () => { passed = true; });
  return { passed, status, body };
}
const request = (token) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });

let failures = 0;
async function check(name, fn) {
  try { await fn(); process.stdout.write(`PASS ${name}\n`); } catch (error) { failures += 1; process.stdout.write(`FAIL ${name}: ${error.message}\n`); }
}

await check('requireUser records aal1 for a password-only session', async () => {
  claims = { sub: 'user-1', email: 'admin@example.com', aal: 'aal1' };
  const req = request('token');
  const result = await run(requireUser, req);
  assert.equal(result.passed, true);
  assert.equal(req.user.aal, 'aal1');
});

await check('requireUser records aal2 after the authenticator code', async () => {
  claims = { sub: 'user-1', email: 'admin@example.com', aal: 'aal2' };
  const req = request('token');
  await run(requireUser, req);
  assert.equal(req.user.aal, 'aal2');
});

await check('requireUser treats a token without aal as aal1', async () => {
  claims = { sub: 'user-1', email: 'admin@example.com' };
  const req = request('token');
  await run(requireUser, req);
  assert.equal(req.user.aal, 'aal1');
});

await check('requireUser still refuses a missing or bad token', async () => {
  claims = null;
  assert.equal((await run(requireUser, request(null))).status, 401);
  assert.equal((await run(requireUser, request('bad'))).status, 401);
});

await check('requireMfa refuses an aal1 admin with 403 mfa_required', async () => {
  const result = await run(requireMfa, { user: { role: 'admin', aal: 'aal1' } });
  assert.equal(result.passed, false);
  assert.equal(result.status, 403);
  assert.equal(result.body.error.code, 'mfa_required');
});

await check('requireMfa lets an aal2 admin through', async () => {
  const result = await run(requireMfa, { user: { role: 'admin', aal: 'aal2' } });
  assert.equal(result.passed, true);
});

await check('requireRole is unchanged', async () => {
  assert.equal((await run(requireRole('admin'), { user: { role: 'school', aal: 'aal2' } })).status, 403);
  assert.equal((await run(requireRole('admin'), { user: { role: 'admin', aal: 'aal1' } })).passed, true);
});

await check('totp matches the RFC 6238 test vectors', async () => {
  // Key "12345678901234567890" in base32; the RFC's 8-digit codes, last 6 digits.
  const key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totp(key, 59_000), '287082');
  assert.equal(totp(key, 1_111_111_109_000), '081804');
  assert.equal(totp(key, 1_234_567_890_000), '005924');
  assert.equal(totp(key, 2_000_000_000_000), '279037');
});

process.stdout.write(failures ? `${failures} failed\n` : 'All passed\n');
process.exitCode = failures ? 1 : 0;
