import { supabase } from '../supabase.js';

export async function requireUser(req, res, next) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!match) return res.status(401).json({ error: { message: 'Sign in required' } });
  const { data, error } = await supabase.auth.getClaims(match[1]);
  if (error || !data?.claims?.sub) return res.status(401).json({ error: { message: 'Session expired' } });
  const { data: profile, error: profileError } = await supabase.from('profiles').select('id, role, username, email').eq('id', data.claims.sub).maybeSingle();
  if (profileError || !profile) return res.status(401).json({ error: { message: 'Session expired' } });
  // aal: "aal1" after a password only, "aal2" after an authenticator app code too.
  req.user = { id: profile.id, role: profile.role, username: profile.username, email: data.claims.email || profile.email, aal: data.claims.aal || 'aal1' };
  next();
}

export const requireRole = (role) => (req, res, next) => req.user?.role === role
  ? next()
  : res.status(403).json({ error: { message: 'Not allowed' } });

// Two-step sign-in: the session must have passed an authenticator app code
// (Supabase MFA, TOTP). Used on every /admin route. GET /me stays open to aal1
// sessions, because the admin app checks the role there before asking for the code.
export const requireMfa = (req, res, next) => req.user?.aal === 'aal2'
  ? next()
  : res.status(403).json({ error: { message: 'Two-step sign-in required', code: 'mfa_required' } });
