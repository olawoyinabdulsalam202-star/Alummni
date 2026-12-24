import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.BREVO_API_KEY = 'test-key-never-log';
process.env.EMAIL_FROM = 'sender@example.test';
process.env.EMAIL_FROM_NAME = 'Alumni Fund';

const { sendEmail, assertMailerConfig } = await import('../src/lib/mailer.js');
const originalFetch = globalThis.fetch;
const originalError = console.error;
const originalWarn = console.warn;
const logs = [];
const warnings = [];
let calls = [];
let responses = [];

globalThis.fetch = async (url, options) => {
  calls.push({ url, options });
  const next = responses.shift();
  if (next instanceof Error) throw next;
  return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
};
console.error = (...parts) => logs.push(parts.join(' '));
console.warn = (...parts) => warnings.push(parts.join(' '));

try {
  responses = [{ status: 201, body: { messageId: 'message-1' } }];
  const sent = await sendEmail({ to: 'to@example.test', subject: 'Subject', html: '<b>HTML</b>', text: 'Text' });
  assert.equal(sent.sent, true);
  assert.equal(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(calls[0].options.headers['api-key'], 'test-key-never-log');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    sender: { name: 'Alumni Fund', email: 'sender@example.test' },
    to: [{ email: 'to@example.test' }], subject: 'Subject', htmlContent: '<b>HTML</b>', textContent: 'Text'
  });

  calls = [];
  responses = [{ status: 500, body: { code: 'temporary_error' } }, { status: 201, body: { messageId: 'message-2' } }];
  assert.equal((await sendEmail({ to: 'to@example.test', subject: 's', text: 't' })).sent, true);
  assert.equal(calls.length, 2);

  calls = [];
  logs.length = 0;
  responses = [{ status: 400, body: { code: 'invalid_parameter' } }];
  assert.equal((await sendEmail({ to: 'private@example.test', subject: 'private subject', text: 'private body' })).sent, false);
  assert.equal(calls.length, 1);

  calls = [];
  responses = [new Error('private-key recipient@example.test secret body'), { status: 201, body: {} }];
  assert.equal((await sendEmail({ to: 'to@example.test', subject: 's', text: 't' })).sent, true);
  assert.equal(calls.length, 2);

  calls = [];
  logs.length = 0;
  responses = [{ status: 400, body: { code: 'safe_code', message: 'private body recipient@example.test test-key-never-log' } }];
  const failed = await sendEmail({ to: 'recipient@example.test', subject: 'private subject', text: 'private body' });
  assert.equal(failed.sent, false);
  assert.equal(calls.length, 1);
  assert.equal(logs.join(' '), 'Email delivery failed: HTTP 400 safe_code');
  assert.doesNotMatch(logs.join(' '), /test-key-never-log|recipient@example\.test|private subject|private body/);

  logs.length = 0;
  responses = [{ status: 429, body: { code: 'too_many_requests' } }];
  await sendEmail({ to: 'to@example.test', subject: 's', text: 't' });
  assert.deepEqual(logs, ['email provider rate limit reached']);

  assert.throws(() => assertMailerConfig({ NODE_ENV: 'production', EMAIL_FROM: 'sender@example.test' }));
  assert.throws(() => assertMailerConfig({ NODE_ENV: 'production', BREVO_API_KEY: 'test-key' }));
  assert.doesNotThrow(() => assertMailerConfig({ NODE_ENV: 'production', BREVO_API_KEY: 'test-key', EMAIL_FROM: 'sender@example.test' }));

  process.env.BREVO_API_KEY = '';
  await sendEmail({ to: 'to@example.test', subject: 's', text: 't' });
  await sendEmail({ to: 'to@example.test', subject: 's', text: 't' });
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings.join(' '), /test-key|to@example\.test/);
  process.stdout.write('mailer tests passed\n');
} finally {
  globalThis.fetch = originalFetch;
  console.error = originalError;
  console.warn = originalWarn;
}
