// Checks the emails schools get after a decision. Run: npm run test:school-emails
import assert from 'node:assert/strict';
import { schoolEmail } from '../src/lib/schoolEmails.js';

process.env.WEB_APP_URL = 'https://example.test/';
const link = 'https://example.test/schools/login';
const changes = schoolEmail('changes_requested', 'Send a clearer scan');
assert.ok(changes.body.includes('What to change:\nSend a clearer scan'));
assert.ok(changes.body.endsWith(link));
assert.ok(!changes.subject.includes('_'));
const approved = schoolEmail('approved', undefined);
assert.ok(approved.body.endsWith(link) && !approved.body.includes('Note from'));
const declined = schoolEmail('declined', 'Not a school');
assert.ok(declined.body.endsWith('Reason:\nNot a school'));
process.stdout.write('PASS school decision emails\n');
