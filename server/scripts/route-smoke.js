import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../src/supabase.js';
import { totp } from './totp.js';

process.env.NODE_ENV = 'test';
process.env.BREVO_API_KEY = '';
process.env.EMAIL_WEBHOOK_SECRET ||= 'route-test-webhook-secret';
process.env.RATE_LIMIT_WINDOW_MS = '3000';
process.env.CORS_ORIGINS = 'http://localhost:3000,http://localhost:5173';
const { default: app, parseAllowedOrigins } = await import('../src/app.js');
const auth = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const tag = randomUUID().replaceAll('-', '').slice(0, 12);
const accounts = [];
const additionalSchoolIds = [];
const checks = [];
let server;
let schoolId;
let projectIds = [];
let categoryId;
const extraCategoryIds = [];

function record(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}\n`);
}
async function request(method, path, { token, body, form, binary = false, origin } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (origin) headers.Origin = origin;
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  if (binary) return { status: response.status, contentType: response.headers.get('content-type'), bytes: await response.arrayBuffer() };
  const content = await response.text();
  try { return { status: response.status, json: content ? JSON.parse(content) : null, text: content, headers: response.headers }; } catch { return { status: response.status, text: content, headers: response.headers }; }
}
function expect(name, result, status, inspect) {
  let ok = result.status === status;
  if (ok && inspect) ok = Boolean(inspect(result));
  record(name, ok, `HTTP ${result.status}, expected ${status}`);
  return result;
}
// Runs checks that don't depend on each other a few at a time.
async function pool(items, run, size = 8) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => { while (queue.length) await run(queue.shift()); }));
}
async function cleanup(name, operation) {
  try {
    const result = await operation();
    if (result?.error) record(`cleanup ${name}`, false);
    return result?.data || null;
  } catch {
    record(`cleanup ${name}`, false);
    return null;
  }
}
async function addAccount(role) {
  const email = `codex-route-${role}-${tag}-${accounts.length}@example.invalid`;
  const password = `T!${randomUUID()}aA9`;
  const { data, error } = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error(`Could not create temporary ${role} identity`);
  accounts.push({ id: data.user.id, email, password });
  const username = `codex_${role}_${tag}_${accounts.length}`;
  const { error: profileError } = await supabase.from('profiles').insert({ id: data.user.id, role, full_name: `Route Test ${role}`, username, email });
  if (profileError) throw new Error(`Could not create temporary ${role} profile`);
  if (role === 'school') {
    const { data: school, error: schoolError } = await supabase.from('schools').insert({ owner_id: data.user.id, name: `Route Test School ${tag}`, school_type: 'public', registration_number: `RT-${tag}-${accounts.length}`, address: 'Test Address', city: 'Lagos', contact_name: 'Route Test Contact', contact_role: 'Principal', contact_email: email, status: 'pending', first_set_year: 1994, last_set_year: 2004 }).select('id').maybeSingle();
    if (schoolError) throw new Error('Could not create temporary test school');
    schoolId = school.id;
    const sets = Array.from({ length: 11 }, (_, i) => 2004 - i).map((year) => ({ school_id: schoolId, year, label: `'${String(year).slice(-2)} Set` }));
    const { error: setsError } = await supabase.from('graduation_sets').insert(sets);
    if (setsError) throw new Error('Could not create temporary graduation sets');
  }
  const { data: signed, error: signError } = await auth.auth.signInWithPassword({ email, password });
  if (signError) throw new Error(`Could not sign in temporary ${role} identity`);
  return signed.session.access_token;
}
// Admin routes need a session that passed the authenticator code (aal2):
// set up an authenticator for the temporary admin and enter its current code.
async function passSecondStep({ email, password }) {
  const client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error: signError } = await client.auth.signInWithPassword({ email, password });
  if (signError) throw new Error('Could not sign in temporary admin for two-step sign-in');
  const { data: factor, error: enrollError } = await client.auth.mfa.enroll({ factorType: 'totp' });
  if (enrollError) throw new Error('Could not set up an authenticator for the temporary admin: is TOTP MFA turned on in Supabase?');
  const { data: verified, error: verifyError } = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code: totp(factor.totp.secret) });
  if (verifyError || !verified?.access_token) throw new Error('Could not pass two-step sign-in for the temporary admin');
  return verified.access_token;
}
async function makeProject(schoolToken, title, targetAmount, status = 'draft') {
  const result = await request('POST', '/schools/me/projects', { token: schoolToken, body: { title, categoryId, targetAmount, pitch: '**Test** [secure](https://example.com) [unsafe](javascript:alert(1)) <script>bad()</script>' } });
  if (result.status !== 201) throw new Error('Could not create test project through API');
  const id = result.json.data.projectId;
  projectIds.push(id);
  if (status === 'active') {
    const { error } = await supabase.from('projects').update({ status: 'active', published_at: new Date().toISOString() }).eq('id', id);
    if (error) throw new Error('Could not activate temporary test project');
  }
  return id;
}
async function signedWebhook(path, payload) {
  const raw = JSON.stringify(payload);
  const eventId = `evt-${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const secret = process.env.EMAIL_WEBHOOK_SECRET;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const { createHmac } = await import('node:crypto');
  const signature = createHmac('sha256', key).update(`${eventId}.${timestamp}.${raw}`).digest('base64');
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'svix-id': eventId, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` }, body: raw });
}

try {
  if (!process.env.SUPABASE_PUBLISHABLE_KEY || !process.env.EMAIL_WEBHOOK_SECRET) throw new Error('Supabase publishable key and webhook secret are required');
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  record('Render trust proxy enabled', app.get('trust proxy') === 1);
  const badOriginConfig = ['*', 'https://example.org/'].every((value) => {
    try { parseAllowedOrigins(value); return false; } catch { return true; }
  });
  record('CORS configuration rejects wildcard and trailing slash', badOriginConfig);
  const health = await request('GET', '/health');
  record('health returns only status ok', health.status === 200 && JSON.stringify(health.json) === JSON.stringify({ status: 'ok' }));
  const localCors = await request('GET', '/health', { origin: 'http://localhost:5173' });
  record('CORS allows an exact localhost origin', localCors.status === 200 && localCors.headers?.get?.('access-control-allow-origin') === 'http://localhost:5173');
  const refusedCors = await request('GET', '/health', { origin: 'https://not-allowed.example' });
  record('CORS rejects an unlisted origin', refusedCors.status === 403);
  const adminPasswordToken = await addAccount('admin');
  const adminToken = await passSecondStep(accounts[accounts.length - 1]);
  const schoolToken = await addAccount('school');
  const primarySchoolId = schoolId;
  const secondSchoolToken = await addAccount('school');
  const secondSchoolId = schoolId;
  additionalSchoolIds.push(secondSchoolId);
  schoolId = primarySchoolId;
  const { data: category, error: categoryError } = await supabase.from('categories').insert({ name: `Route Test Category ${tag}` }).select('id').maybeSingle();
  if (categoryError) throw new Error('Could not create temporary test category');
  categoryId = category.id;
  const anonymousProject = await makeProject(schoolToken, `Anonymous Test ${tag}`, 1000000, 'active');
  const racingProject = await makeProject(schoolToken, `Race Test ${tag}`, 100, 'active');
  const tenWayProject = await makeProject(schoolToken, `Ten Way Race ${tag}`, 100, 'active');
  await pool(Array.from({ length: 13 }, (_, index) => index), (index) => makeProject(schoolToken, `Paging ${tag} ${index}`, 1000, 'active'), 5);

  const publicCases = [
    ['GET', '/health', 200], ['GET', '/public/stats', 200], ['GET', '/public/categories', 200],
    ['GET', '/public/projects/urgent?limit=4', 200], ['GET', '/public/projects?page=1&pageSize=1', 200],
    ['GET', '/public/contributions/recent?limit=4', 200], ['GET', `/public/projects/${anonymousProject}`, 200],
    ['GET', `/public/projects/slug/${(await supabase.from('projects').select('slug').eq('id', anonymousProject).maybeSingle()).data.slug}`, 200],
    ['GET', `/public/projects/${anonymousProject}/budget-items`, 200], ['GET', `/public/projects/${anonymousProject}/updates`, 200],
    ['GET', `/public/projects/${anonymousProject}/supporters`, 200], ['GET', `/public/projects/${anonymousProject}/contribution-summary`, 200],
  ];
  await pool(publicCases, async ([method, path, status]) => expect(`public ${method} ${path.split('?')[0]}`, await request(method, path), status));
  const page = await request('GET', '/public/projects?page=1&pageSize=1');
  record('pageSize one-item page', page.status === 200 && page.json.data.items.length <= 1 && page.json.data.page === 1);
  const encodedCategory = encodeURIComponent(`Route Test Category ${tag}`);
  const pageOne = await request('GET', `/public/projects?category=${encodedCategory}&page=1&pageSize=6`);
  const pageTwo = await request('GET', `/public/projects?category=${encodedCategory}&page=2&pageSize=6`);
  const pageThree = await request('GET', `/public/projects?category=${encodedCategory}&page=3&pageSize=6`);
  record('pageSize pages stay full until the last page', pageOne.status === 200 && pageTwo.status === 200 && pageThree.status === 200 && pageOne.json.data.items.length === 6 && pageTwo.json.data.items.length === 6 && pageThree.json.data.items.length === 4 && pageOne.json.data.total === 16 && pageThree.json.data.page === 3);
  expect('pageSize rejects 25', await request('GET', '/public/projects?pageSize=25'), 400);
  expect('invalid share channel', await request('POST', `/public/projects/${anonymousProject}/shares`, { body: { channel: 'email' } }), 400);
  expect('valid share', await request('POST', `/public/projects/${anonymousProject}/shares`, { body: { channel: 'copy_link' } }), 200);
  const detail = await request('GET', `/public/projects/${anonymousProject}`);
  const sets = detail.json.data.school.graduationSets;
  record('graduation sets newest first and labelled', detail.status === 200 && sets.length === 11 && sets[0].label === "'04 Set" && sets.at(-1).label === "'94 Set");
  const actualSets = await supabase.from('graduation_sets').select('id,label').eq('school_id', schoolId).order('year', { ascending: false });
  record('graduation set IDs match database', JSON.stringify(sets) === JSON.stringify(actualSets.data));

  const anonymousEmail = `anon-secret-${tag}@example.invalid`;
  const anonymousName = `ANON-LEAK-${tag}`;
  const anon = await request('POST', '/contributions', { body: { projectId: anonymousProject, amount: 500, visibility: 'anonymous', fullName: anonymousName, graduationSetId: sets[0].id, receiptEmail: anonymousEmail, dedication: `${anonymousName} ${anonymousEmail}` } });
  expect('anonymous pledge create', anon, 201);
  record('anonymous create response masks name/email', !anon.text.includes(anonymousName) && !anon.text.includes(anonymousEmail) && anon.json.data.receipt.visibleAs === 'Anonymous Supporter');
  const anonId = anon.json.data.contributionId;
  const anonRef = anon.json.data.reference;
  expect('contribution summary leaves out money already pledged', await request('GET', `/public/projects/${anonymousProject}/contribution-summary`), 200, (r) => r.json.data.amountRemaining === 999500 && r.json.data.minimumAmount === 500);
  const receipt = await request('GET', `/contributions/${anonRef}/receipt`);
  expect('receipt JSON', receipt, 200);
  record('anonymous receipt hides dedication, name and email', receipt.json.data.visibleAs === 'Anonymous Supporter' && receipt.json.data.dedication === null && !receipt.text.includes(anonymousName) && !receipt.text.includes(anonymousEmail));
  const pdf = await request('GET', `/contributions/${anonRef}/receipt.pdf`, { binary: true });
  record('receipt PDF response', pdf.status === 200 && pdf.contentType?.includes('application/pdf'));
  const inboxBeforeReceive = await request('GET', '/schools/me/inbox', { token: schoolToken });
  expect('school inbox', inboxBeforeReceive, 200);
  record('anonymous inbox masks name/email', !inboxBeforeReceive.text.includes(anonymousName) && !inboxBeforeReceive.text.includes(anonymousEmail) && inboxBeforeReceive.text.includes('Anonymous Supporter'));
  const anonInbox = await request('GET', `/schools/me/inbox/${anonId}`, { token: schoolToken });
  expect('school inbox detail', anonInbox, 200);
  record('anonymous detail masks name/email and dedication', !anonInbox.text.includes(anonymousName) && !anonInbox.text.includes(anonymousEmail) && anonInbox.json.data.receipt.dedication === null);
  expect('mark received requires note', await request('POST', `/schools/me/contributions/${anonId}/mark-received`, { token: schoolToken, body: { receivedAt: new Date().toISOString(), note: '  ' } }), 400);
  expect('mark received success', await request('POST', `/schools/me/contributions/${anonId}/mark-received`, { token: schoolToken, body: { receivedAt: new Date().toISOString(), note: 'Route smoke receipt' } }), 200);
  const supporters = await request('GET', `/public/projects/${anonymousProject}/supporters`);
  record('anonymous public supporters masks name/email', supporters.status === 200 && !supporters.text.includes(anonymousName) && !supporters.text.includes(anonymousEmail) && supporters.text.includes('Anonymous Supporter'));
  const recent = await request('GET', '/public/contributions/recent?limit=20');
  record('anonymous recent public gifts masks name/email', recent.status === 200 && !recent.text.includes(anonymousName) && !recent.text.includes(anonymousEmail));

  const raceBody = { projectId: racingProject, amount: 100, visibility: 'public', fullName: 'Race Donor', graduationSetId: sets[0].id, receiptEmail: `race-${tag}@example.invalid`, isFullRemaining: true };
  const race = await Promise.all([request('POST', '/contributions', { body: raceBody }), request('POST', '/contributions', { body: raceBody })]);
  record('two simultaneous full-remaining pledges: one succeeds and second conflicts', race.map((r) => r.status).sort().join(',') === '201,409', race.map((r) => r.status).join(','));
  const racingContribution = race.find((r) => r.status === 201)?.json.data.contributionId;
  const tenWayBody = { ...raceBody, projectId: tenWayProject, receiptEmail: `ten-way-${tag}@example.invalid` };
  const tenWayRace = await Promise.all(Array.from({ length: 10 }, () => request('POST', '/contributions', { body: tenWayBody })));
  const { data: tenWayRows } = await supabase.from('contributions').select('amount,status').eq('project_id', tenWayProject);
  const tenWayTotal = (tenWayRows || []).filter((row) => ['pledged', 'received'].includes(row.status)).reduce((sum, row) => sum + Number(row.amount), 0);
  record('ten simultaneous full-remaining pledges fit exactly once and never exceed target', tenWayRace.filter((r) => r.status === 201).length === 1 && tenWayRace.filter((r) => r.status === 409).length === 9 && tenWayTotal <= 10000, `successes=${tenWayRace.filter((r) => r.status === 201).length}, conflicts=${tenWayRace.filter((r) => r.status === 409).length}, totalKobo=${tenWayTotal}`);

  const badLogin = await request('POST', '/auth/schools/login', { body: { schoolName: 'wrong', identifier: 'missing@example.invalid', password: 'wrong-password' } });
  expect('bad login credentials', badLogin, 401);
  expect('username availability', await request('GET', `/auth/schools/username-available?username=codex_missing_${tag}`), 200);
  const me = await request('GET', '/me', { token: schoolToken }); expect('school /me', me, 200);
  const adminMe = await request('GET', '/me', { token: adminToken }); expect('admin /me', adminMe, 200);
  expect('admin /me with password only (aal1)', await request('GET', '/me', { token: adminPasswordToken }), 200);
  expect('admin route refuses password-only session', await request('GET', '/admin/stats', { token: adminPasswordToken }), 403, (r) => r.json?.error?.code === 'mfa_required');
  expect('school login success',await request('POST','/auth/schools/login',{body:{schoolName:`Route Test School ${tag}`,identifier:accounts.find((a)=>a.id===me.json.data.id).email,password:accounts.find((a)=>a.id===me.json.data.id).password}}),200);
  expect('wrong school name login',await request('POST','/auth/schools/login',{body:{schoolName:'Wrong School',identifier:accounts.find((a)=>a.id===me.json.data.id).email,password:accounts.find((a)=>a.id===me.json.data.id).password}}),401);
  expect('school token refused admin role', await request('GET', '/admin/stats', { token: schoolToken }), 403);
  expect('admin token refused school role', await request('GET', '/schools/me', { token: adminToken }), 403);
  expect('school missing token', await request('GET', '/schools/me'), 401);
  expect('admin missing token', await request('GET', '/admin/stats'), 401);

  await pool([['GET','/schools/me'],['GET','/schools/me/verification-status'],['GET','/schools/me/dashboard'],['GET','/schools/me/projects'],['GET','/schools/me/donations'],['GET','/schools/me/donors'],['GET','/schools/me/inbox/to-email-count'],['GET','/schools/me/inbox/unread-count']], async ([method, path]) => expect(`school ${method} ${path}`, await request(method,path,{token:schoolToken}),200));
  expect('graduation range patch', await request('PATCH','/schools/me',{token:schoolToken,body:{firstSetYear:1994,lastSetYear:2004}}),200);
  expect('graduation range bad input', await request('PATCH','/schools/me',{token:schoolToken,body:{firstSetYear:2005,lastSetYear:1994}}),400);
  expect('school document bad input', await request('POST','/schools/me/documents',{token:schoolToken,form:new FormData()}),400);
  expect('school logo bad input', await request('POST','/schools/me/logo',{token:schoolToken,form:new FormData()}),400);
  const logoForm=new FormData();logoForm.set('file',new Blob(['test image'],{type:'image/png'}),'logo.png');
  expect('school logo success',await request('POST','/schools/me/logo',{token:schoolToken,form:logoForm}),200);

  // These sections don't depend on each other, so they run at the same time.
  let changeRequest, docsResponse, draftId, editProjectId, cancelProject;
  const sections = await Promise.allSettled([
    // registration
    async () => {
    const registrationEmail=`codex-register-${tag}@example.invalid`;
    const registered=await request('POST','/auth/schools/register',{body:{schoolType:'private',name:`Registered Test ${tag}`,username:`registered_${tag}`,email:registrationEmail,phone:`+234803${tag.slice(0,7)}`,registrationNumber:`REG-${tag}`,address:'Test Address',password:`T!${randomUUID()}aA9`,contactPersonName:'Test Contact',contactPersonRole:'Bursar'}});
    expect('school registration success',registered,201);
    if(registered.status===201){const userResult=await auth.auth.getUser(registered.json.data.session.access_token);if(userResult.data.user){accounts.push({id:userResult.data.user.id,email:registrationEmail});const {data:registeredSchool}=await supabase.from('schools').select('id').eq('owner_id',userResult.data.user.id).maybeSingle();if(registeredSchool)additionalSchoolIds.push(registeredSchool.id);}}
    },
    // change requests
    async () => {
    changeRequest = await request('POST','/schools/me/change-requests',{token:schoolToken,body:{name:`Renamed Route School ${tag}`,reason:'Test school name change'}});
    expect('school change request create',changeRequest,201);
    expect('admin change request list',await request('GET','/admin/school-change-requests',{token:adminToken}),200);
    expect('admin change request approve',await request('POST',`/admin/school-change-requests/${changeRequest.json.data.requestId}`,{token:adminToken,body:{decision:'approve'}}),200);
    const rejectedChange=await request('POST','/schools/me/change-requests',{token:schoolToken,body:{address:'Rejected test address'}});
    if(rejectedChange.status===201)expect('admin change request reject',await request('POST',`/admin/school-change-requests/${rejectedChange.json.data.requestId}`,{token:adminToken,body:{decision:'reject',note:'Reject test'}}),200);
    },
    // documents and school decisions
    async () => {
    const missingDocs = await request('POST',`/admin/schools/${schoolId}/approve`,{token:adminToken,body:{}});
    record('school approval names missing document kinds',missingDocs.status===409&&['registration_certificate','accreditation','proof_of_address'].every((kind)=>missingDocs.text.includes(kind)));

    docsResponse = [];
    for (const docType of ['registration_certificate','accreditation','proof_of_address']) {
      const form = new FormData(); form.set('docType',docType); form.set('files',new Blob(['%PDF-1.4 test'],{type:'application/pdf'}),`${docType}.pdf`);
      const result = await request('POST','/schools/me/documents',{token:schoolToken,form});
      expect(`upload ${docType}`,result,201);
      docsResponse.push(result.json.data[0]);
    }
    const schoolAdminDetail = await request('GET',`/admin/schools/${schoolId}`,{token:adminToken}); expect('admin school detail',schoolAdminDetail,200);
    for (const document of docsResponse) {
      expect('admin document signed URL',await request('GET',`/admin/school-documents/${document.id}/url`,{token:adminToken}),200);
      expect('admin document validity rejects non-boolean',await request('PATCH',`/admin/school-documents/${document.id}`,{token:adminToken,body:{isValid:'true'}}),400);
      expect('admin document valid update',await request('PATCH',`/admin/school-documents/${document.id}`,{token:adminToken,body:{isValid:true}}),200);
    }
    expect('admin school approval after valid documents',await request('POST',`/admin/schools/${schoolId}/approve`,{token:adminToken,body:{}}),200);
    expect('admin school request changes',await request('POST',`/admin/schools/${schoolId}/request-changes`,{token:adminToken,body:{note:'Please review updated details'}}),200);
    // The round trip: the school sees the note, sends a new file, and only that file needs checking again.
    expect('school sees what to change',await request('GET','/schools/me/verification-status',{token:schoolToken}),200,(r)=>r.json.data.status==='changes_requested'&&r.json.data.reviewerNote==='Please review updated details');
    const fixedForm = new FormData(); fixedForm.set('docType','accreditation'); fixedForm.set('files',new Blob(['%PDF-1.4 fixed'],{type:'application/pdf'}),'fixed.pdf');
    const fixedDoc = await request('POST','/schools/me/documents',{token:schoolToken,form:fixedForm}); expect('school uploads a corrected document',fixedDoc,201);
    const oldAccreditation = docsResponse[1]; docsResponse[1] = fixedDoc.json.data[0];
    expect('corrected document replaces the old one and returns to review',await request('GET',`/admin/schools/${schoolId}`,{token:adminToken}),200,({json:{data:d}})=>d.school.status==='pending'&&d.documents.length===3&&!d.documents.some((x)=>x.id===oldAccreditation.id)&&d.documents.every((x)=>x.isValid===(x.id!==docsResponse[1].id)));
    expect('approval waits for the corrected document',await request('POST',`/admin/schools/${schoolId}/approve`,{token:adminToken,body:{}}),409);
    await request('PATCH',`/admin/school-documents/${docsResponse[1].id}`,{token:adminToken,body:{isValid:true}});
    expect('school approved after its changes',await request('POST',`/admin/schools/${schoolId}/approve`,{token:adminToken,body:{}}),200);
    expect('admin school decline',await request('POST',`/admin/schools/${schoolId}/decline`,{token:adminToken,body:{reason:'Test decline'}}),200);
    },
    // project review
    async () => {
    draftId = await makeProject(schoolToken,`Submit Project ${tag}`,1000);
    expect('school project list',await request('GET','/schools/me/projects',{token:schoolToken}),200);
    const draftDetail = await request('GET',`/schools/me/projects/${draftId}`,{token:schoolToken}); expect('school project detail',draftDetail,200);
    record('Markdown pitch strips HTML and unsafe links',!draftDetail.text.includes('<script>')&&!draftDetail.text.includes('javascript:')&&draftDetail.text.includes('https://example.com'));
    expect('school project patch',await request('PATCH',`/schools/me/projects/${draftId}`,{token:schoolToken,body:{headline:'Updated headline'}}),200);
    expect('school project patch rejects unknown key',await request('PATCH',`/schools/me/projects/${draftId}`,{token:schoolToken,body:{unknownField:'x'}}),400);
    expect('school budget rejects invalid lines',await request('PUT',`/schools/me/projects/${draftId}/budget-items`,{token:schoolToken,body:[{item:'bad',quantity:0,unitCost:-1}]}),400);
    expect('school submit rejects empty budget',await request('POST',`/schools/me/projects/${draftId}/submit`,{token:schoolToken,body:{}}),400);
    expect('school budget items save',await request('PUT',`/schools/me/projects/${draftId}/budget-items`,{token:schoolToken,body:[{item:'Test item',quantity:2,unitCost:500}]}),200);
    const projectMediaForm = new FormData(); projectMediaForm.set('files',new Blob(['image'],{type:'image/png'}),'project.png');
    const projectMediaResult = await request('POST',`/schools/me/projects/${draftId}/media`,{token:schoolToken,form:projectMediaForm});
    expect('project media upload',projectMediaResult,201);
    if(projectMediaResult.status===201)expect('project media delete',await request('DELETE',`/schools/me/projects/${draftId}/media/${projectMediaResult.json.data[0].id}`,{token:schoolToken}),200);
    expect('school project submit',await request('POST',`/schools/me/projects/${draftId}/submit`,{token:schoolToken,body:{}}),200);
    expect('submitted project edit refused',await request('PATCH',`/schools/me/projects/${draftId}`,{token:schoolToken,body:{title:'No'}}),409);
    expect('admin projects list',await request('GET','/admin/projects?status=pending_review',{token:adminToken}),200);
    expect('admin project detail',await request('GET',`/admin/projects/${draftId}`,{token:adminToken}),200);
    const checks = Object.fromEntries(['costsReasonable','totalMatchesTarget','pitchClear','mediaQuality','noMisleadingClaims','completionDateRealistic','schoolInGoodStanding'].map((key)=>[key,true]));
    expect('admin review rejects a check that is not true or false',await request('PUT',`/admin/projects/${draftId}/review`,{token:adminToken,body:{checks:{pitchClear:'yes'}}}),400);
    expect('admin review saves one tick at a time',await request('PUT',`/admin/projects/${draftId}/review`,{token:adminToken,body:{checks:{pitchClear:true},note:''}}),200,(r)=>r.json.data.checks.pitchClear===true&&r.json.data.checks.mediaQuality===false);
    expect('admin approval refused until every check is ticked',await request('POST',`/admin/projects/${draftId}/approve`,{token:adminToken,body:{}}),409);
    expect('admin project review',await request('PUT',`/admin/projects/${draftId}/review`,{token:adminToken,body:{checks,note:'Reviewed'}}),200);
    expect('admin project approval',await request('POST',`/admin/projects/${draftId}/approve`,{token:adminToken,body:{}}),200);
    editProjectId=await makeProject(schoolToken,`Edits Project ${tag}`,1000);
    await supabase.from('projects').update({status:'pending_review'}).eq('id',editProjectId);
    expect('admin request project edits',await request('POST',`/admin/projects/${editProjectId}/request-edits`,{token:adminToken,body:{note:'Please revise'}}),200);
    const declinedProjectId=await makeProject(schoolToken,`Decline Project ${tag}`,1000);
    expect('admin decline project',await request('POST',`/admin/projects/${declinedProjectId}/decline`,{token:adminToken,body:{reason:'Test decline'}}),200);
    },
    // updates
    async () => {
    const mediaForm = new FormData(); mediaForm.set('files',new Blob(['image'],{type:'image/png'}),'proof.png');
    const uploadedUpdateMedia=await request('POST',`/schools/me/projects/${anonymousProject}/updates/media`,{token:schoolToken,form:mediaForm});
    expect('school project update media upload',uploadedUpdateMedia,201);
    const updateResult = await request('POST',`/schools/me/projects/${anonymousProject}/updates`,{token:schoolToken,body:{quickStatus:'work_started',note:'Test update',mediaIds:uploadedUpdateMedia.json.data.map((m)=>m.id)}});
    expect('school project update create and media association',updateResult,201);
    expect('school update list',await request('GET',`/schools/me/projects/${anonymousProject}/updates`,{token:schoolToken}),200);
    expect('public update list',await request('GET',`/public/projects/${anonymousProject}/updates`),200);
    expect('public update media appears',await request('GET',`/public/projects/${anonymousProject}/updates`),200,(r)=>r.json.data.some((u)=>u.media?.length));
    },
    // donations and inbox
    async () => {
    const anonymousDonations = await request('GET','/schools/me/donations',{token:schoolToken});
    record('school donation list masks anonymous name/email',anonymousDonations.status===200&&!anonymousDonations.text.includes(anonymousName)&&!anonymousDonations.text.includes(anonymousEmail));
    const schoolProjectDonors=await request('GET',`/schools/me/projects/${anonymousProject}/donors`,{token:schoolToken});
    record('school project donors mask anonymous name/email',schoolProjectDonors.status===200&&!schoolProjectDonors.text.includes(anonymousName)&&!schoolProjectDonors.text.includes(anonymousEmail));
    expect('school inbox email filter',await request('GET','/schools/me/inbox?toEmail=true',{token:schoolToken}),200);
    expect('school inbox read',await request('PATCH',`/schools/me/inbox/${anonId}/read`,{token:schoolToken,body:{}}),200);
    expect('school inbox email',await request('POST',`/schools/me/inbox/${anonId}/emails`,{token:schoolToken,body:{subject:'Test',body:'Test message'}}),201);
    const schoolPdf = await request('GET',`/schools/me/inbox/${anonId}/receipt.pdf`,{token:schoolToken,binary:true});
    record('school receipt PDF',schoolPdf.status===200&&schoolPdf.contentType?.includes('application/pdf'));
    },
    // receiving and cancelling
    async () => {
    if (racingContribution) expect('admin transaction mark received requires note',await request('POST',`/admin/transactions/${racingContribution}/mark-received`,{token:adminToken,body:{receivedAt:new Date().toISOString(),note:'  '}}),400);
    if (racingContribution) expect('admin transaction mark received',await request('POST',`/admin/transactions/${racingContribution}/mark-received`,{token:adminToken,body:{receivedAt:new Date().toISOString(),note:'Test received'}}),200);
    expect('school contribution cancellation',await request('POST',`/schools/me/contributions/${anonId}/cancel`,{token:schoolToken,body:{reason:'Already received'}}),409);
    const {data:createdCancelProject,error:cancelProjectError}=await supabase.from('projects').insert({school_id:schoolId,slug:`cancel-${tag}`,title:'Cancel test',category_id:categoryId,pitch:'Test',target_amount:1000000,status:'active'}).select('id').maybeSingle();
    if(cancelProjectError) throw new Error('Could not create cancellation fixture'); cancelProject=createdCancelProject; projectIds.push(cancelProject.id);
    const cancelPledge=await request('POST','/contributions',{body:{projectId:cancelProject.id,amount:500,visibility:'public',fullName:'Cancel donor',graduationSetId:sets[0].id,receiptEmail:`cancel-${tag}@example.invalid`}});expect('cancel pledge create',cancelPledge,201);
    expect('school contribution cancel',await request('POST',`/schools/me/contributions/${cancelPledge.json.data.contributionId}/cancel`,{token:schoolToken,body:{reason:'Test cancellation'}}),200);
    const adminCancelPledge=await request('POST','/contributions',{body:{projectId:cancelProject.id,amount:500,visibility:'public',fullName:'Admin cancel donor',graduationSetId:sets[0].id,receiptEmail:`admin-cancel-${tag}@example.invalid`}});expect('admin cancel pledge create',adminCancelPledge,201);
    expect('admin contribution cancel',await request('POST',`/admin/transactions/${adminCancelPledge.json.data.contributionId}/cancel`,{token:adminToken,body:{reason:'Test admin cancellation'}}),200);
    },
    // admin lists, notes and categories
    async () => {
    await pool([['GET','/admin/stats'],['GET','/admin/attention'],['GET','/admin/schools'],['GET','/admin/transactions?page=1'],['GET','/admin/transactions?followUp=true'],['GET','/admin/notes'],['GET','/admin/notes?filter=follow_up_due'],['GET','/admin/notes?filter=done'],['GET','/admin/note-subjects?search=Route'],['GET','/admin/transactions/'+anonId]], async ([method,path]) => expect(`admin ${method} ${path}`,await request(method,path,{token:adminToken}),200));
    const adminTransactions = await request('GET','/admin/transactions?page=1',{token:adminToken});
    const adminSubjects = await request('GET',`/admin/note-subjects?search=${encodeURIComponent(anonymousName)}`,{token:adminToken});
    record('admin transaction and donor subject responses omit anonymous identity',!adminTransactions.text.includes(anonymousName)&&!adminTransactions.text.includes(anonymousEmail)&&!adminSubjects.text.includes(anonymousName)&&!adminSubjects.text.includes(anonymousEmail));
    expect('admin school list changes_requested filter',await request('GET','/admin/schools?status=changes_requested',{token:adminToken}),200);
    expect('admin note create',await request('POST','/admin/notes',{token:adminToken,body:{subjectType:'school',subjectId:schoolId,kind:'follow_up',body:'Test followup',followUpDate:new Date().toISOString().slice(0,10)}}),201);
    const note={subjectType:'school',subjectId:schoolId,kind:'call',body:'Complete note test'};
    const savedNote=await request('POST','/admin/notes',{token:adminToken,body:note});
    if(savedNote.status===201)expect('admin note done update',await request('PATCH',`/admin/notes/${savedNote.json.data.id}`,{token:adminToken,body:{isDone:true}}),200);
    },
  ].map((section) => section()));
  const broken = sections.find((section) => section.status === 'rejected');
  if (broken) throw broken.reason;

  // Reply formats the web and admin apps rely on (docs/api-document-changes.md there).
  const isNumber = (...values) => values.every((v) => typeof v === 'number' && Number.isFinite(v));
  const get = (path, token) => request('GET', path, { token });
  await Promise.all([
    get(`/public/projects/${anonymousProject}`).then((r) => expect('format: project story is the pitch', r, 200, (r) => r.json.data.story.startsWith('**Test**') && r.json.data.amountRemaining === 999500)),
    get(`/public/projects/${draftId}/budget-items`).then((r) => expect('format: public budget lines have cost', r, 200, (r) => r.json.data.length === 1 && r.json.data[0].cost === 500 && r.json.data[0].quantity === 2)),
    get(`/public/projects/${anonymousProject}/updates`).then((r) => expect('format: update author is the school contact', r, 200, (r) => r.json.data[0].authorRole === 'Principal')),
    get('/schools/me/dashboard', schoolToken).then((r) => expect('format: dashboard counts each received gift', r, 200, (r) => r.json.data.donorCount === 2)),
    get('/schools/me/projects', schoolToken).then((r) => expect('format: project list has totals', r, 200, (r) => r.json.data.every((p) => isNumber(p.totalReceived, p.totalPledged, p.targetAmount, p.donorCount)) && r.json.data.find((p) => p.id === anonymousProject).totalReceived === 500)),
    get(`/schools/me/projects/${anonymousProject}`, schoolToken).then((r) => expect('format: school project page', r, 200, ({ json: { data: p } }) => p.categoryId === categoryId && p.totalReceived === 500 && p.donorCount === 1 && p.updates[0].publishedAt && p.updates[0].title === p.title && p.reviewerNote === null)),
    get(`/schools/me/projects/${editProjectId}`, schoolToken).then((r) => expect('format: school sees why edits were requested', r, 200, (r) => r.json.data.reviewerNote === 'Please revise')),
  ]);
  expect('format: project patch returns the project', await request('PATCH', `/schools/me/projects/${editProjectId}`, { token: schoolToken, body: { title: `Edited ${tag}` } }), 200, (r) => r.json.data.title === `Edited ${tag}` && r.json.data.categoryId === categoryId && Array.isArray(r.json.data.budgetItems));
  expect('format: budget saves cost', await request('PUT', `/schools/me/projects/${editProjectId}/budget-items`, { token: schoolToken, body: [{ item: 'Chairs', quantity: 4, cost: 250 }] }), 200, (r) => r.json.data.items[0].cost === 250 && r.json.data.total === 1000);
  await Promise.all([
    get(`/schools/me/projects/${anonymousProject}/donors`, schoolToken).then((r) => expect('format: anonymous donor email is null', r, 200, (r) => r.json.data[0].isAnonymous && r.json.data[0].email === null)),
    get('/schools/me/donors?search=race', schoolToken).then((r) => expect('format: donor search', r, 200, (r) => r.json.data.length === 1 && r.json.data[0].name === 'Race Donor')),
    get('/schools/me/donors?search=nobody', schoolToken).then((r) => expect('format: donor search without a match', r, 200, (r) => r.json.data.length === 0)),
  ]);
  const threeDocs = new FormData();
  for (const docType of ['registration_certificate', 'accreditation', 'proof_of_address']) { threeDocs.append('files', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), `${docType}.pdf`); threeDocs.append('docType', docType); }
  expect('format: three documents in one upload', await request('POST', '/schools/me/documents', { token: secondSchoolToken, form: threeDocs }), 201, (r) => r.json.data.length === 3 && r.json.data.every((d) => d.fileName === `${d.docType}.pdf`));
  const changeAgain = await request('POST', '/schools/me/change-requests', { token: secondSchoolToken, body: { address: 'New test address' } });
  expect('format: change request comes back whole', changeAgain, 201, (r) => r.json.data.status === 'pending' && r.json.data.changes[0].to === 'New test address' && r.json.data.createdAt);
  expect('admin change request reject for the format check', await request('POST', `/admin/school-change-requests/${changeAgain.json.data.requestId}`, { token: adminToken, body: { decision: 'reject', note: 'Send proof' } }), 200);
  expect('format: a refused change reads declined', await get('/schools/me', secondSchoolToken), 200, (r) => r.json.data.latestChangeRequest.status === 'declined' && r.json.data.latestChangeRequest.adminNote === 'Send proof');

  const emailPledge = await request('POST', '/contributions', { body: { projectId: cancelProject.id, amount: 500, visibility: 'public', fullName: 'Email donor', graduationSetId: sets[0].id, receiptEmail: `email-${tag}@example.invalid` } });
  expect('email format pledge create', emailPledge, 201);
  const emailPledgeId = emailPledge.json.data.contributionId;
  const waiting = async () => { const { items, total } = (await get('/schools/me/inbox?toEmail=true', schoolToken)).json.data; return { total, row: items.find((i) => i.contributionId === emailPledgeId) }; };
  const waitingBefore = await waiting();
  record('format: new pledge waits for an email', waitingBefore.row?.emailsSent === 0 && waitingBefore.row.lastEmailAt === null);
  expect('format: to-email count', await get('/schools/me/inbox/to-email-count', schoolToken), 200, (r) => r.json.data.toEmail === waitingBefore.total);
  await request('POST', `/schools/me/inbox/${emailPledgeId}/emails`, { token: schoolToken, body: { subject: 'Account details', body: 'Our account number' } });
  record('format: an email that failed still waits', Boolean((await waiting()).row));
  // No provider in tests, so mark the message sent by hand.
  await supabase.from('pledge_messages').update({ delivery_status: 'sent' }).eq('contribution_id', emailPledgeId).eq('sender', 'school');
  await supabase.from('email_log').update({ status: 'sent' }).eq('contribution_id', emailPledgeId).eq('template', 'school_message');
  record('format: emailed pledge stops waiting', await waiting().then((now) => !now.row && now.total === waitingBefore.total - 1));
  await Promise.all([
    get('/schools/me/inbox', schoolToken).then((r) => expect('format: inbox row shows the last email', r, 200, (r) => { const row = r.json.data.items.find((i) => i.contributionId === emailPledgeId); return row.emailsSent === 1 && row.lastEmailPreview === 'Our account number' && row.lastEmailAt; })),
    get(`/schools/me/inbox/${emailPledgeId}`, schoolToken).then((r) => expect('format: pledge page has status and emails', r, 200, (r) => r.json.data.receipt.status === 'pledged' && r.json.data.emails.length === 1 && r.json.data.emails[0].subject === 'Account details' && r.json.data.emails[0].sentAt)),
    get('/admin/attention', adminToken).then((r) => expect('format: attention figures are counts', r, 200, ({ json: { data: a } }) => isNumber(a.total, a.schoolVerifications, a.projectApprovals, a.pledgeFollowUps, a.receivedThisWeek) && a.schoolVerifications >= 1 && a.pledgeFollowUps >= 1 && a.receivedThisWeek >= 2)),
    get('/admin/stats', adminToken).then((r) => expect('format: stats count projects published this month', r, 200, (r) => r.json.data.projectsThisMonth >= 1 && r.json.data.receivedThisMonth >= 600)),
    get(`/admin/schools/${schoolId}`, adminToken).then((r) => expect('format: admin school page', r, 200, (r) => r.json.data.contactPerson.name === 'Route Test Contact' && r.json.data.school.registrationNumber.startsWith('RT-'))),
    get(`/admin/projects/${draftId}`, adminToken).then((r) => expect('format: admin project page', r, 200, ({ json: { data: d } }) => d.project.category === `Route Test Category ${tag}` && d.project.submittedAt && d.budgetItems[0].id)),
    get('/admin/notes', adminToken).then((r) => expect('format: notes list has names', r, 200, (r) => Array.isArray(r.json.data) && r.json.data.some((n) => n.subjectName === `Renamed Route School ${tag}` && n.authorName === 'Route Test admin' && n.isDone === false && n.createdAt))),
  ]);
  const donorNote = await request('POST', '/admin/notes', { token: adminToken, body: { subjectType: 'donor', subjectId: emailPledgeId, kind: 'call', body: 'Donor note' } });
  expect('format: a new note comes back with its donor', donorNote, 201, (r) => r.json.data.subjectName === 'Email donor');

  // Categories: list with project counts, add, rename, and the refusals.
  const adminCategories = await request('GET','/admin/categories',{token:adminToken});
  expect('admin categories list counts projects',adminCategories,200,(r)=>r.json.data.find((c)=>c.id===categoryId)?.projectCount>0);
  const newCategory = await request('POST','/admin/categories',{token:adminToken,body:{name:`  Route   Added ${tag} `}});
  if(newCategory.status===201)extraCategoryIds.push(newCategory.json.data.id);
  expect('admin category create tidies spaces',newCategory,201,(r)=>r.json.data.name===`Route Added ${tag}`&&r.json.data.projectCount===0);
  expect('admin category create refuses same name in another case',await request('POST','/admin/categories',{token:adminToken,body:{name:`ROUTE ADDED ${tag}`}}),409);
  expect('admin category create requires a name',await request('POST','/admin/categories',{token:adminToken,body:{name:'  '}}),400);
  expect('admin category create refuses a long name',await request('POST','/admin/categories',{token:adminToken,body:{name:'x'.repeat(41)}}),400);
  const renamePath=`/admin/categories/${extraCategoryIds[0]}`;
  expect('admin category rename',await request('PATCH',renamePath,{token:adminToken,body:{name:`Route Renamed ${tag}`}}),200,(r)=>r.json.data.name===`Route Renamed ${tag}`);
  expect('renamed category is public',await request('GET','/public/categories'),200,(r)=>r.json.data.some((c)=>c.name===`Route Renamed ${tag}`));
  expect('admin category rename refuses a taken name',await request('PATCH',renamePath,{token:adminToken,body:{name:`route test category ${tag}`}}),409);
  expect('admin category rename unknown id',await request('PATCH','/admin/categories/00000000-0000-0000-0000-000000000000',{token:adminToken,body:{name:'Nope'}}),404);
  expect('admin category rename malformed id',await request('PATCH','/admin/categories/nope',{token:adminToken,body:{name:'Nope'}}),404);
  // Help and Terms. Saving is checked offline (npm run test:pages): a save here would show on the live site.
  for (const slug of ['help','terms']) expect(`public ${slug} page`,await request('GET',`/public/pages/${slug}`),200,(r)=>r.json.data.slug===slug&&Array.isArray(r.json.data.sections)&&!('updated_by' in r.json.data));
  expect('unknown public page',await request('GET','/public/pages/nope'),404);
  expect('admin page save refuses a section without text',await request('PUT','/admin/pages/help',{token:adminToken,body:{sections:[{title:'Only a title'}]}}),400);
  expect('admin resend receipt without provider',await request('POST',`/admin/transactions/${anonId}/resend-receipt`,{token:adminToken,body:{}}),200);
  const withdrawal=await request('POST','/schools/me/change-requests',{token:schoolToken,body:{address:'Withdraw this test address'}});
  if(withdrawal.status===201)expect('school pending change request withdrawal',await request('DELETE',`/schools/me/change-requests/${withdrawal.json.data.requestId}`,{token:schoolToken}),200);
  const wrongChannel=await request('POST',`/public/projects/${anonymousProject}/shares`,{body:{channel:'sms'}});expect('share bad channel',wrongChannel,400);
  expect('unknown receipt',await request('GET','/contributions/NOT-A-REFERENCE/receipt'),404);
  expect('wrong role admin route',await request('GET','/admin/transactions',{token:schoolToken}),403);
  expect('wrong role school route',await request('GET','/schools/me/inbox',{token:adminToken}),403);

  const webhookToken = (await supabase.from('contributions').select('reply_token').eq('id',anonId).maybeSingle()).data.reply_token;
  const inbound = await signedWebhook('/webhooks/email-inbound',{type:'email.received',data:{to:[`pledge-${webhookToken}@${process.env.EMAIL_REPLY_DOMAIN}`],subject:`${anonymousName} ${anonymousEmail}`,text:`Signed by ${anonymousName}, contact ${anonymousEmail}`}});
  record('signed inbound webhook',inbound.status===200,`HTTP ${inbound.status}`);
  expect('bad unsigned email event',await request('POST','/webhooks/email-events',{body:{type:'email.delivered'}}),401);
  const anonConversation = await request('GET',`/schools/me/inbox/${anonId}`,{token:schoolToken});
  record('anonymous inbound email content and subject are hidden',anonConversation.status===200&&!anonConversation.text.includes(anonymousName)&&!anonConversation.text.includes(anonymousEmail)&&anonConversation.text.includes('Anonymous Supporter sent a reply'));
  const privacyReads=[['GET','/public/stats'],['GET','/public/categories'],['GET','/public/projects/urgent?limit=12'],['GET','/public/projects?page=1&pageSize=12'],['GET','/public/contributions/recent?limit=20'],['GET',`/public/projects/${anonymousProject}`],['GET',`/public/projects/${anonymousProject}/budget-items`],['GET',`/public/projects/${anonymousProject}/updates`],['GET',`/public/projects/${anonymousProject}/supporters`],['GET',`/public/projects/${anonymousProject}/contribution-summary`],['GET',`/contributions/${anonRef}/receipt`],['GET','/schools/me'],['GET','/schools/me/verification-status'],['GET','/schools/me/dashboard'],['GET','/schools/me/projects'],['GET',`/schools/me/projects/${anonymousProject}`],['GET',`/schools/me/projects/${anonymousProject}/updates`],['GET',`/schools/me/projects/${anonymousProject}/donors`],['GET','/schools/me/donations'],['GET','/schools/me/donors'],['GET','/schools/me/inbox'],['GET','/schools/me/inbox/to-email-count'],['GET','/schools/me/inbox/unread-count'],['GET',`/schools/me/inbox/${anonId}`]];
  let privacyPassed=true;
  await pool(privacyReads, async ([method,path]) => {const result=await request(method,path,{token:schoolToken});if(result.status<200||result.status>=300||result.text.includes(anonymousName)||result.text.includes(anonymousEmail))privacyPassed=false;});
  record('anonymous name/email absent from all public and school JSON read routes',privacyPassed);
  const otherSchoolInbox = await request('GET','/schools/me/inbox',{token:secondSchoolToken});
  record('second school cannot see first school inbox records',otherSchoolInbox.status===200&&!otherSchoolInbox.text.includes(anonRef)&&otherSchoolInbox.json.data.items.length===0);
  const otherSchoolUnread = await request('GET','/schools/me/inbox/unread-count',{token:secondSchoolToken});
  record('second school unread count excludes first school messages',otherSchoolUnread.status===200&&otherSchoolUnread.json.data.unread===0);
  const crossSchoolCases=[
    ['GET',`/schools/me/projects/${anonymousProject}`],['PATCH',`/schools/me/projects/${anonymousProject}`,{headline:'forbidden'}],
    ['PUT',`/schools/me/projects/${anonymousProject}/budget-items`,[]],['POST',`/schools/me/projects/${anonymousProject}/submit`,{}],
    ['POST',`/schools/me/projects/${anonymousProject}/media`,new FormData()],['DELETE',`/schools/me/projects/${anonymousProject}/media/00000000-0000-0000-0000-000000000000`],
    ['GET',`/schools/me/projects/${anonymousProject}/updates`],['POST',`/schools/me/projects/${anonymousProject}/updates`,{quickStatus:'work_started',note:'forbidden'}],
    ['POST',`/schools/me/projects/${anonymousProject}/updates/media`,new FormData()],['GET',`/schools/me/projects/${anonymousProject}/donors`],
    ['GET',`/schools/me/inbox/${anonId}`],['PATCH',`/schools/me/inbox/${anonId}/read`,{}],
    ['POST',`/schools/me/inbox/${anonId}/emails`,{subject:'forbidden',body:'forbidden'}],['GET',`/schools/me/inbox/${anonId}/receipt.pdf`,undefined,true],
    ['POST',`/schools/me/contributions/${anonId}/mark-received`,{receivedAt:new Date().toISOString(),note:'forbidden'}],
    ['POST',`/schools/me/contributions/${anonId}/cancel`,{reason:'forbidden'}],
    ['DELETE',`/schools/me/change-requests/${changeRequest.json.data.requestId}`],
  ];
  await pool(crossSchoolCases, async ([method,path,body,binary]) => {const result=await request(method,path,{token:secondSchoolToken,body:body instanceof FormData?undefined:body,form:body instanceof FormData?body:undefined,binary:Boolean(binary)});record(`cross-school denied ${method} ${path.split('/').slice(-2).join('/')}`,result.status===404,`HTTP ${result.status}, expected 404`);});

  const loginAttempts=await Promise.all(Array.from({length:12},()=>request('POST','/auth/schools/login',{body:{schoolName:'Wrong',identifier:`missing-${tag}@example.invalid`,password:'wrong'}})));
  record('school login throttles after its limit',loginAttempts.some((result)=>result.status===429));
  await new Promise((resolve)=>setTimeout(resolve,3100));
  expect('school login recovers after rate-limit window',await request('POST','/auth/schools/login',{body:{schoolName:'Wrong',identifier:`missing-${tag}@example.invalid`,password:'wrong'}}),401);
  const registrationAttempts=await Promise.all(Array.from({length:6},()=>request('POST','/auth/schools/register',{body:{}})));
  record('school registration throttles after its limit',registrationAttempts.some((result)=>result.status===429));
  await new Promise((resolve)=>setTimeout(resolve,3100));
  expect('school registration recovers after rate-limit window',await request('POST','/auth/schools/register',{body:{}}),400);
  const pledgeAttempts=await Promise.all(Array.from({length:22},()=>request('POST','/contributions',{body:{}})));
  record('pledge creation throttles after its limit',pledgeAttempts.some((result)=>result.status===429));
  await new Promise((resolve)=>setTimeout(resolve,3100));
  expect('pledge creation recovers after rate-limit window',await request('POST','/contributions',{body:{}}),400);
  expect('root /me without token',await request('GET','/me'),401);

  const schoolProtected=[['GET','/schools/me'],['PATCH','/schools/me'],['GET','/schools/me/verification-status'],['POST','/schools/me/documents'],['POST','/schools/me/logo'],['GET','/schools/me/dashboard'],['GET','/schools/me/projects'],['POST','/schools/me/projects'],['GET',`/schools/me/projects/${draftId}`],['PATCH',`/schools/me/projects/${draftId}`],['PUT',`/schools/me/projects/${draftId}/budget-items`],['POST',`/schools/me/projects/${draftId}/submit`],['POST',`/schools/me/projects/${draftId}/media`],['DELETE',`/schools/me/projects/${draftId}/media/00000000-0000-0000-0000-000000000000`],['GET',`/schools/me/projects/${anonymousProject}/updates`],['POST',`/schools/me/projects/${anonymousProject}/updates`],['POST',`/schools/me/projects/${anonymousProject}/updates/media`],['GET',`/schools/me/projects/${anonymousProject}/donors`],['GET','/schools/me/donations'],['GET','/schools/me/donors'],['GET','/schools/me/inbox'],['GET','/schools/me/inbox/to-email-count'],['GET','/schools/me/inbox/unread-count'],['GET',`/schools/me/inbox/${anonId}`],['PATCH',`/schools/me/inbox/${anonId}/read`],['POST',`/schools/me/inbox/${anonId}/emails`],['GET',`/schools/me/inbox/${anonId}/receipt.pdf`],['POST',`/schools/me/contributions/${anonId}/mark-received`],['POST',`/schools/me/contributions/${anonId}/cancel`],['POST','/schools/me/change-requests'],['DELETE','/schools/me/change-requests/00000000-0000-0000-0000-000000000000']];
  await pool(schoolProtected, async ([method,path]) => {expect(`missing token ${method} ${path}`,await request(method,path),401);expect(`wrong role ${method} ${path}`,await request(method,path,{token:adminToken}),403);});
  const adminProtected=[['PUT','/admin/pages/help'],['GET','/admin/categories'],['POST','/admin/categories'],['PATCH',`/admin/categories/${categoryId}`],['GET','/admin/stats'],['GET','/admin/attention'],['GET','/admin/schools'],['GET',`/admin/schools/${schoolId}`],['GET',`/admin/school-documents/${docsResponse[0].id}/url`],['PATCH',`/admin/school-documents/${docsResponse[0].id}`],['POST',`/admin/schools/${schoolId}/approve`],['POST',`/admin/schools/${schoolId}/request-changes`],['POST',`/admin/schools/${schoolId}/decline`],['GET','/admin/school-change-requests'],['POST','/admin/school-change-requests/00000000-0000-0000-0000-000000000000'],['GET','/admin/projects'],['GET',`/admin/projects/${draftId}`],['PUT',`/admin/projects/${draftId}/review`],['POST',`/admin/projects/${draftId}/approve`],['POST',`/admin/projects/${draftId}/request-edits`],['POST',`/admin/projects/${draftId}/decline`],['GET','/admin/transactions'],['GET',`/admin/transactions/${anonId}`],['POST',`/admin/transactions/${anonId}/mark-received`],['POST',`/admin/transactions/${anonId}/cancel`],['POST',`/admin/transactions/${anonId}/resend-receipt`],['GET','/admin/notes'],['POST','/admin/notes'],['GET','/admin/note-subjects'],['PATCH','/admin/notes/00000000-0000-0000-0000-000000000000']];
  await pool(adminProtected, async ([method,path]) => {expect(`missing token ${method} ${path}`,await request(method,path),401);expect(`wrong role ${method} ${path}`,await request(method,path,{token:schoolToken}),403);});
} catch (error) {
  record('test harness exception', false, error.message);
} finally {
  if (schoolId) {
    const updates = await cleanup('update lookup', () => supabase.from('project_updates').select('id').in('project_id', projectIds));
    const updateIds = (updates || []).map((u) => u.id);
    if (updateIds.length) {
      const media = await cleanup('update media lookup', () => supabase.from('project_update_media').select('storage_path').in('update_id', updateIds));
      if (media?.length) await cleanup('update media storage', () => supabase.storage.from('project-media').remove(media.map((m) => m.storage_path)));
      await cleanup('update media rows', () => supabase.from('project_update_media').delete().in('update_id', updateIds));
    }
    const schoolIds = [...new Set([schoolId, ...additionalSchoolIds])];
    const docs = await cleanup('document lookup', () => supabase.from('school_documents').select('storage_path').in('school_id', schoolIds));
    if (docs?.length) await cleanup('document storage', () => supabase.storage.from('school-documents').remove(docs.map((d) => d.storage_path)));
    const schools = await cleanup('school logo lookup', () => supabase.from('schools').select('logo_url').in('id', schoolIds));
    const logoPaths = (schools || []).map((school) => school.logo_url?.split('/school-logos/')[1]).filter(Boolean);
    if (logoPaths.length) await cleanup('school logo storage', () => supabase.storage.from('school-logos').remove(logoPaths));
    const projectMedia = await cleanup('project media lookup', () => supabase.from('project_media').select('storage_path').in('project_id', projectIds));
    if (projectMedia?.length) await cleanup('project media storage', () => supabase.storage.from('project-media').remove(projectMedia.map((m) => m.storage_path)));
    if (projectIds.length) await cleanup('contributions', () => supabase.from('contributions').delete().in('project_id', projectIds));
    if (schoolIds.length) await cleanup('school notes', () => supabase.from('admin_notes').delete().in('subject_id', schoolIds));
    if (schoolIds.length) await cleanup('school change requests', () => supabase.from('school_change_requests').delete().in('school_id', schoolIds));
    if (accounts.length) await cleanup('audit log', () => supabase.from('audit_log').delete().in('actor_id', accounts.map((a) => a.id)));
    if (projectIds.length) await cleanup('projects', () => supabase.from('projects').delete().in('id', projectIds));
    if (schoolIds.length) await cleanup('schools', () => supabase.from('schools').delete().in('id', schoolIds));
    if (extraCategoryIds.length) await cleanup('added categories', () => supabase.from('categories').delete().in('id', extraCategoryIds));
    if (categoryId) await cleanup('category', () => supabase.from('categories').delete().eq('id', categoryId));
  }
  for (const account of accounts) {
    await cleanup('account audit log', () => supabase.from('audit_log').delete().eq('actor_id', account.id));
    await cleanup('account notes', () => supabase.from('admin_notes').delete().eq('author_id', account.id));
    await cleanup('account', () => supabase.auth.admin.deleteUser(account.id));
  }
  if (server) await new Promise((resolve) => server.close(resolve));
}

const failed = checks.filter((check) => !check.ok);
process.stdout.write(`\n${checks.length - failed.length}/${checks.length} checks passed\n`);
if (failed.length) process.exitCode = 1;
