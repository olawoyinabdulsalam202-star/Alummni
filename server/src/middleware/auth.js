import { supabase } from '../supabase.js';

export async function requireUser(req, res, next) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!match) return res.status(401).json({ error: { message: 'Sign in required' } });
  const { data, error } = await supabase.auth.getClaims(match[1]);
  if (error || !data?.claims?.sub) return res.status(401).json({ error: { message: 'Session expired' } });
  const { data: profile, error: profileError } = await supabase.from('profiles').select('id, role, username, email').eq('id', data.claims.sub).maybeSingle();
  if (profileError || !profile) return res.status(401).json({ error: { message: 'Session expired' } });
  req.user = { id: profile.id, role: profile.role, username: profile.username, email: data.claims.email || profile.email };
  next();
}

export const requireRole = (role) => (req, res, next) => req.user?.role === role
  ? next()
  : res.status(403).json({ error: { message: 'Not allowed' } });
