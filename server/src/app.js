import cors from 'cors';
import express from 'express';
import publicRoutes from './routes/public.js';
import authRoutes from './routes/auth.js';
import contributionRoutes from './routes/contributions.js';
import schoolRoutes from './routes/schools.js';
import webhookRoutes from './routes/webhooks.js';
import adminRoutes from './routes/admin.js';
import { requireUser } from './middleware/auth.js';
import { supabase } from './supabase.js';

const app = express();
app.set('trust proxy', 1);
export function parseAllowedOrigins(value = '') {
  const origins = value.split(',').map((origin) => origin.trim()).filter(Boolean);
  for (const origin of origins) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw new Error('CORS_ORIGINS must contain exact origins without trailing slashes'); }
    if (origin === '*' || parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('CORS_ORIGINS must contain exact origins without trailing slashes');
    }
  }
  return origins;
}
const allowedOrigins = parseAllowedOrigins(process.env.CORS_ORIGINS || '');

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(Object.assign(new Error('Not allowed'), { status: 403 }));
  },
  allowedHeaders: ['Content-Type', 'Authorization'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
}));
app.use(express.json({ verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.use('/public', publicRoutes);
app.use('/auth', authRoutes);
app.get('/me', requireUser, async (req, res) => {
  const { data: profile, error } = await supabase.from('profiles').select('id, email, username, role').eq('id', req.user.id).maybeSingle();
  if (error || !profile) return res.status(500).json({ error: { message: 'Could not load account' } });
  const { data: school, error: schoolError } = req.user.role === 'school'
    ? await supabase.from('schools').select('id').eq('owner_id', req.user.id).maybeSingle()
    : { data: null, error: null };
  if (schoolError) return res.status(500).json({ error: { message: 'Could not load account' } });
  res.json({ data: { ...profile, schoolId: school?.id || null } });
});
app.use(contributionRoutes);
app.use(schoolRoutes);
app.use(webhookRoutes);
app.use('/admin', adminRoutes);

app.use((req, res) => {
  res.status(404).json({ error: { message: 'Not found' } });
});

app.use((error, req, res, next) => {
  const status = error.status || (error.type === 'entity.parse.failed' ? 400 : 500);
  const message = status === 500
    ? 'Server error'
    : status === 400 && error.type === 'entity.parse.failed'
      ? 'Invalid request'
      : error.message;
  res.status(status).json({ error: { message } });
});

export default app;
