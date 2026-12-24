import { Router } from 'express';
import { createClient } from '@supabase/supabase-js';
import { rateLimit } from 'express-rate-limit';
import { supabase } from '../supabase.js';
import { requireUser } from '../middleware/auth.js';

const router = Router();
const fail = (res, status, message) => res.status(status).json({ error: { message } });
const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const windowMs = Math.max(1000, Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000);
const registerLimit = rateLimit({ windowMs, limit: 5, standardHeaders: true, legacyHeaders: false, handler: (req, res) => fail(res, 429, 'Too many registration attempts') });
const loginLimit = rateLimit({ windowMs, limit: 10, standardHeaders: true, legacyHeaders: false, handler: (req, res) => fail(res, 429, 'Too many login attempts') });

router.get('/schools/username-available', async (req, res) => {
  const username = String(req.query.username || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{3,30}$/.test(username)) return fail(res, 400, 'Enter a valid username');
  const { data, error } = await supabase.from('profiles').select('id').eq('username', username).maybeSingle();
  if (error) return fail(res, 500, 'Could not check username');
  res.json({ data: { available: !data } });
});

router.post('/schools/register', registerLimit, async (req, res) => {
  const b = req.body || {};
  const required = ['schoolType', 'name', 'username', 'email', 'phone', 'registrationNumber', 'address', 'password', 'contactPersonName', 'contactPersonRole'];
  if (required.some((key) => typeof b[key] !== 'string' || !b[key].trim())) return fail(res, 400, 'Complete all required fields');
  if (!['private', 'public'].includes(b.schoolType)) return fail(res, 400, 'Invalid school type');
  if (!process.env.SUPABASE_PUBLISHABLE_KEY) return fail(res, 500, 'Authentication is not configured');
  const { data: created, error: createError } = await supabase.auth.admin.createUser({ email: b.email.trim().toLowerCase(), password: b.password, email_confirm: true });
  if (createError) return fail(res, 400, 'Could not register school');
  const userId = created.user.id;
  const { error: profileError } = await supabase.from('profiles').insert({ id: userId, role: 'school', full_name: b.contactPersonName.trim(), username: b.username.trim().toLowerCase(), email: b.email.trim().toLowerCase(), phone: b.phone.trim() });
  const { data: school, error: schoolError } = await supabase.from('schools').insert({ owner_id: userId, name: b.name.trim(), school_type: b.schoolType, registration_number: b.registrationNumber.trim(), address: b.address.trim(), contact_name: b.contactPersonName.trim(), contact_role: b.contactPersonRole.trim(), contact_email: b.email.trim().toLowerCase(), contact_phone: b.phone.trim() }).select('id').maybeSingle();
  if (profileError || schoolError) {
    await supabase.auth.admin.deleteUser(userId);
    return fail(res, 400, 'Could not register school');
  }
  const { data: signed, error: signError } = await authClient.auth.signInWithPassword({ email: b.email.trim().toLowerCase(), password: b.password });
  if (signError) return fail(res, 500, 'Could not start session');
  res.status(201).json({ data: { schoolId: school.id, session: signed.session } });
});

router.post('/schools/login', loginLimit, async (req, res) => {
  const { schoolName, identifier, password } = req.body || {};
  if (![schoolName, identifier, password].every((v) => typeof v === 'string' && v.trim())) return fail(res, 400, 'Complete all login fields');
  const id = identifier.trim().toLowerCase();
  let query = supabase.from('profiles').select('id, email, schools!inner(name)').eq('role', 'school');
  if (id.includes('@')) query = query.eq('email', id);
  else if (/^\+?[\d\s()-]+$/.test(id)) query = query.eq('phone', id);
  else query = query.eq('username', id);
  const { data: profile } = await query.maybeSingle();
  const normalize = (value) => value.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!profile || normalize(profile.schools.name) !== normalize(schoolName)) return fail(res, 401, 'Wrong login details');
  const { data, error } = await authClient.auth.signInWithPassword({ email: profile.email, password });
  if (error) return fail(res, 401, 'Wrong login details');
  res.json({ data: { session: data.session } });
});

export default router;
