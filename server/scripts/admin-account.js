import { randomBytes } from 'node:crypto';

export function newAdminPassword() {
  return randomBytes(24).toString('base64url');
}

export async function ensureAdmin(client, email, resetPassword = false) {
  const { data: profile, error: profileError } = await client.from('profiles').select('id,role').eq('email', email).maybeSingle();
  if (profileError) throw new Error('Could not inspect admin profile');
  if (profile) {
    if (profile.role !== 'admin') throw new Error('Email belongs to a non-admin account');
    if (!resetPassword) return { changed: false, password: null };
    const password = newAdminPassword();
    const { error } = await client.auth.admin.updateUserById(profile.id, { password });
    if (error) throw new Error('Could not reset admin password');
    return { changed: true, password };
  }

  const password = newAdminPassword();
  const { data: created, error: createError } = await client.auth.admin.createUser({ email, password, email_confirm: true });
  if (createError || !created?.user?.id) throw new Error('Could not create admin account');
  const username = `admin_${randomBytes(8).toString('hex')}`;
  const { error: insertError } = await client.from('profiles').insert({ id: created.user.id, role: 'admin', full_name: 'Alumni Fund Admin', username, email });
  if (insertError) {
    await client.auth.admin.deleteUser(created.user.id);
    throw new Error('Could not save admin profile');
  }
  return { changed: true, password };
}
