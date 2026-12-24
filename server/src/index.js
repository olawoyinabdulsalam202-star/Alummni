import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envPath)) process.loadEnvFile(envPath);

const { default: app } = await import('./app.js');
await import('./supabase.js');

const port = Number(process.env.PORT) || 4000;

app.listen(port, '0.0.0.0', () => {
  process.stdout.write(`Alumni Fund API listening on ${port}\n`);
});
