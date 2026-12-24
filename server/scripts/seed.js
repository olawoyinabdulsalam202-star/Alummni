import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const required = ['SUPABASE_URL','SUPABASE_SECRET_KEY','SEED_ADMIN_EMAIL','SEED_ADMIN_PASSWORD','SEED_SCHOOL_EMAIL','SEED_SCHOOL_PASSWORD'];
if (required.some((key) => !process.env[key])) throw new Error(`Set ${required.filter((key) => !process.env[key]).join(', ')}`);
async function user(email, password) {
  const { data: list, error: listError } = await admin.auth.admin.listUsers({ perPage: 1000 });
  if (listError) throw new Error('Could not inspect seed users');
  const found = list.users.find((item) => item.email?.toLowerCase() === email.toLowerCase());
  if (found) return found;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error('Could not create seed user');
  return data.user;
}
const adminUser = await user(process.env.SEED_ADMIN_EMAIL, process.env.SEED_ADMIN_PASSWORD);
const schoolUser = await user(process.env.SEED_SCHOOL_EMAIL, process.env.SEED_SCHOOL_PASSWORD);
const { error: adminProfileError } = await admin.from('profiles').upsert({ id: adminUser.id, role: 'admin', full_name: 'Alumni Fund Admin', username: 'alumnifund_admin', email: adminUser.email }, { onConflict: 'id' });
if (adminProfileError) throw new Error('Could not save admin profile');
const { data: category, error: categoryError } = await admin.from('categories').upsert({ name: 'School Facilities' }, { onConflict: 'name' }).select('id').maybeSingle();
if (categoryError || !category) throw new Error('Could not save seed category');
const { data: school, error: schoolError } = await admin.from('schools').upsert({ owner_id: schoolUser.id, name: 'Alumni Fund Demonstration School', school_type: 'public', registration_number: 'AF-DEMO-001', address: 'Ikeja, Lagos', city: 'Lagos', contact_name: 'Demo Contact', contact_role: 'Principal', contact_email: schoolUser.email, status: 'approved', verified_at: new Date().toISOString(), first_set_year: 1994, last_set_year: 2004 }, { onConflict: 'owner_id' }).select('id').maybeSingle();
if (schoolError || !school) throw new Error('Could not save seed school');
const years = Array.from({ length: 11 }, (_, i) => 2004 - i);
const { error: setsError } = await admin.from('graduation_sets').upsert(years.map((year) => ({ school_id: school.id, year, label: `'${String(year).slice(-2)} Set` })), { onConflict: 'school_id,year' });
if (setsError) throw new Error('Could not save graduation sets');
for (const [index, status] of ['active','active','draft'].entries()) {
  const slug = `alumni-demo-project-${index + 1}`;
  const { data: project, error } = await admin.from('projects').upsert({ school_id: school.id, slug, title: `Demonstration Project ${index + 1}`, category_id: category.id, pitch: '**A demonstration project** for the Alumni Fund API seed.', target_amount: 50000000, status, ...(status === 'active' ? { published_at: new Date().toISOString() } : {}) }, { onConflict: 'slug' }).select('id').maybeSingle();
  if (error || !project) throw new Error('Could not save seed project');
  if (index === 0) {
    const { data: existing } = await admin.from('contributions').select('id').eq('reference','AFDEMO-PLEDGE-1').maybeSingle();
    if (!existing) {
      const { data: sets } = await admin.from('graduation_sets').select('id').eq('school_id', school.id).eq('year', 1994).limit(1);
      const { error: pledgeError } = await admin.rpc('create_pledge_if_available', { p_reference: 'AFDEMO-PLEDGE-1', p_reply_token: randomUUID(), p_project_id: project.id, p_amount: 2500000, p_visibility: 'public', p_full_name: 'Demo Alumni', p_graduation_set_id: sets?.[0]?.id || null, p_receipt_email: process.env.SEED_ADMIN_EMAIL, p_dedication: 'For our school', p_allow_contact: false, p_is_full_remaining: false });
      if (pledgeError) throw new Error('Could not save named seed pledge');
    }
    const { data: anonExisting } = await admin.from('contributions').select('id').eq('reference','AFDEMO-PLEDGE-2').maybeSingle();
    if (!anonExisting) {
      const { error: anonError } = await admin.rpc('create_pledge_if_available', { p_reference: 'AFDEMO-PLEDGE-2', p_reply_token: randomUUID(), p_project_id: project.id, p_amount: 1000000, p_visibility: 'anonymous', p_full_name: null, p_graduation_set_id: null, p_receipt_email: process.env.SEED_ADMIN_EMAIL, p_dedication: 'In memory', p_allow_contact: false, p_is_full_remaining: false });
      if (anonError) throw new Error('Could not save anonymous seed pledge');
    }
  }
}
process.stdout.write('Seed data prepared.\n');
