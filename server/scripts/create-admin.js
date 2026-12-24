import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { createClient } from '@supabase/supabase-js';
import { ensureAdmin } from './admin-account.js';

const email = process.argv[2]?.trim().toLowerCase();
const resetPassword = process.argv.includes('--reset-password');
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || process.argv.slice(2).some((arg) => arg.startsWith('--') && arg !== '--reset-password')) {
  stderr.write('Usage: npm run create-admin -- admin@example.com [--reset-password]\n');
  process.exitCode = 1;
} else if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
  stderr.write('SUPABASE_URL and SUPABASE_SECRET_KEY are required\n');
  process.exitCode = 1;
} else {
  let projectHost;
  try { projectHost = new URL(process.env.SUPABASE_URL).host; } catch {
    stderr.write('SUPABASE_URL is invalid\n');
    process.exitCode = 1;
  }
  if (projectHost) {
    stdout.write(`Supabase project host: ${projectHost}\n`);
    const prompt = createInterface({ input: stdin, output: stdout });
    const answer = await prompt.question('Type yes to continue: ');
    prompt.close();
    if (answer !== 'yes') process.exitCode = 1;
    else {
      try {
        const client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
        const result = await ensureAdmin(client, email, resetPassword);
        if (result.password) stdout.write(`${result.password}\n`);
      } catch (error) {
        stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      }
    }
  }
}
