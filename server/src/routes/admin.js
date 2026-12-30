import { Router } from 'express';
import { supabase } from '../supabase.js';
import { requireUser, requireRole, requireMfa } from '../middleware/auth.js';
import { sendSchoolMessage, sendReceipt } from '../email.js';
import { budgetLine, money, sentStatuses } from '../lib/projects.js';
import { pageSlugs, pageView, readSections } from '../lib/pages.js';

const router = Router();
router.use(requireUser, requireRole('admin'), requireMfa);
const fail = (res, status, message) => res.status(status).json({ error: { message } });
const followUpCutoff = () => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 2, 12)).toISOString().slice(0, 10);
};
const audit = (actor, action, type, id, details = {}) => supabase.from('audit_log').insert({ actor_id: actor, action, target_type: type, target_id: id, details });
const documentKinds = ['registration_certificate', 'accreditation', 'proof_of_address'];

router.get('/stats', async (req, res) => {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const head = { count: 'exact', head: true };
  const [{ data: pledges, error }, { count: activeProjects }, { count: projectsThisMonth }, { count: pendingSchools }, { count: pendingProjects }] = await Promise.all([
    supabase.from('contributions').select('amount,status,received_at'),
    supabase.from('projects').select('id', head).eq('status', 'active'),
    supabase.from('projects').select('id', head).in('status', ['active', 'completed']).gte('published_at', monthStart.toISOString()),
    supabase.from('schools').select('id', head).eq('status', 'pending'),
    supabase.from('projects').select('id', head).eq('status', 'pending_review'),
  ]);
  if (error) return fail(res, 500, 'Could not load admin stats');
  const total = (rows) => money(rows.reduce((sum, row) => sum + Number(row.amount), 0));
  const received = pledges.filter((p) => p.status === 'received');
  res.json({ data: {
    totalReceived: total(received),
    receivedThisMonth: total(received.filter((p) => new Date(p.received_at) >= monthStart)),
    totalPledged: total(pledges.filter((p) => p.status === 'pledged')),
    activeProjects: activeProjects || 0, projectsThisMonth: projectsThisMonth || 0,
    pendingSchools: pendingSchools || 0, pendingProjects: pendingProjects || 0,
  } });
});

// Each figure is a count: the Overview queues link to the lists themselves.
router.get('/attention', async (req, res) => {
  const start = new Date(); start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); start.setHours(0, 0, 0, 0);
  const head = { count: 'exact', head: true };
  const [{ data: emailed, error }, { count: receivedThisWeek }, { count: schoolVerifications }, { count: projectApprovals }] = await Promise.all([
    supabase.from('email_log').select('contribution_id,contributions!inner(status)').eq('template', 'school_message').in('status', sentStatuses).eq('contributions.status', 'pledged'),
    supabase.from('contributions').select('id', head).eq('status', 'received').gte('received_at', start.toISOString()),
    supabase.from('schools').select('id', head).eq('status', 'pending'),
    supabase.from('projects').select('id', head).eq('status', 'pending_review'),
  ]);
  if (error) return fail(res, 500, 'Could not load attention items');
  const pledgeFollowUps = new Set(emailed.map((e) => e.contribution_id)).size;
  res.json({ data: { total: (schoolVerifications || 0) + (projectApprovals || 0) + pledgeFollowUps, schoolVerifications: schoolVerifications || 0, projectApprovals: projectApprovals || 0, pledgeFollowUps, receivedThisWeek: receivedThisWeek || 0 } });
});

router.get('/schools', async (req, res) => {
  let q = supabase.from('schools').select('id,name,city,created_at,status').order('created_at', { ascending: false });
  if (req.query.status) q = q.eq('status', req.query.status);
  const { data, error } = await q; if (error) return fail(res, 500, 'Could not load schools');
  res.json({ data: data.map((s) => ({ id: s.id, name: s.name, city: s.city, registeredAt: s.created_at, status: s.status })) });
});

router.get('/schools/:schoolId', async (req, res) => {
  const { data: school, error } = await supabase.from('schools').select('*').eq('id', req.params.schoolId).maybeSingle();
  if (error) return fail(res, 500, 'Could not load school'); if (!school) return fail(res, 404, 'School not found');
  const { data: documents, error: docError } = await supabase.from('school_documents').select('*').eq('school_id', school.id).order('created_at', { ascending: false });
  if (docError) return fail(res, 500, 'Could not load school documents');
  res.json({ data: { school: { id: school.id, name: school.name, schoolType: school.school_type, registrationNumber: school.registration_number, address: school.address, city: school.city, email: school.contact_email, phone: school.contact_phone, registeredAt: school.created_at, status: school.status, reviewerNote: school.reviewer_note }, contactPerson: { name: school.contact_name, fullName: school.contact_name, role: school.contact_role, email: school.contact_email, phone: school.contact_phone }, documents: documents.map((d) => ({ id: d.id, docType: d.doc_type, fileName: d.file_name, size: d.size_bytes, isValid: d.is_valid })) } });
});

router.get('/school-documents/:documentId/url', async (req, res) => {
  const { data: doc, error } = await supabase.from('school_documents').select('storage_path').eq('id', req.params.documentId).maybeSingle();
  if (error) return fail(res, 500, 'Could not load document'); if (!doc) return fail(res, 404, 'Document not found');
  const { data, error: signError } = await supabase.storage.from('school-documents').createSignedUrl(doc.storage_path, 300);
  if (signError) return fail(res, 500, 'Could not create document link');
  res.json({ data: { url: data.signedUrl, expiresAt: new Date(Date.now() + 300000).toISOString() } });
});

router.patch('/school-documents/:documentId', async (req, res) => {
  if (typeof req.body?.isValid !== 'boolean') return fail(res, 400, 'isValid must be a boolean');
  const { data, error } = await supabase.from('school_documents').update({ is_valid: req.body.isValid }).eq('id', req.params.documentId).select('id,doc_type,file_name,size_bytes,is_valid').maybeSingle();
  if (error) return fail(res, 500, 'Could not update document'); if (!data) return fail(res, 404, 'Document not found');
  const decisionLog = await audit(req.user.id, 'school_document_validity_changed', 'school_document', data.id, { isValid: data.is_valid });
  if (decisionLog.error) return fail(res, 500, 'Could not record decision');
  res.json({ data: { id: data.id, docType: data.doc_type, fileName: data.file_name, size: data.size_bytes, isValid: data.is_valid } });
});

async function schoolDecision(req, res, status, note) {
  const { data: school } = await supabase.from('schools').select('*').eq('id', req.params.schoolId).maybeSingle();
  if (!school) return fail(res, 404, 'School not found');
  if (status === 'approved') {
    const { data: docs, error } = await supabase.from('school_documents').select('doc_type,is_valid').eq('school_id', school.id);
    if (error) return fail(res, 500, 'Could not validate school documents');
    const missing = documentKinds.filter((kind) => !docs.some((d) => d.doc_type === kind));
    const invalid = docs.filter((d) => !d.is_valid).map((d) => d.doc_type);
    const blocked = [...new Set([...missing, ...invalid])];
    if (blocked.length) return fail(res, 409, `School documents must be uploaded and valid: ${blocked.join(', ')}`);
  }
  const { error } = await supabase.from('schools').update({ status, reviewer_note: note || null, ...(status === 'approved' ? { verified_at: new Date().toISOString() } : {}) }).eq('id', school.id);
  if (error) return fail(res, 500, 'Could not update school');
  const log = await audit(req.user.id, `school_${status}`, 'school', school.id, { note }); if (log.error) return fail(res, 500, 'Could not record decision');
  await sendSchoolMessage({ to: school.contact_email, subject: `Alumni Fund school review: ${status}`, body: note || `Your school was ${status}.` });
  res.json({ data: { status } });
}
router.post('/schools/:schoolId/approve', (req, res) => schoolDecision(req, res, 'approved', req.body?.note));
router.post('/schools/:schoolId/request-changes', (req, res) => typeof req.body?.note !== 'string' || !req.body.note.trim() ? fail(res, 400, 'Note is required') : schoolDecision(req, res, 'changes_requested', req.body.note.trim()));
router.post('/schools/:schoolId/decline', (req, res) => typeof req.body?.reason !== 'string' || !req.body.reason.trim() ? fail(res, 400, 'Reason is required') : schoolDecision(req, res, 'declined', req.body.reason.trim()));

router.get('/school-change-requests', async (req, res) => {
  const { data, error } = await supabase.from('school_change_requests').select('id,school_id,created_at,reason,changes,schools(name)').eq('status', 'pending').order('created_at');
  if (error) return fail(res, 500, 'Could not load change requests');
  res.json({ data: data.map((row) => ({ id: row.id, schoolId: row.school_id, schoolName: row.schools.name, createdAt: row.created_at, reason: row.reason, changes: row.changes || [] })) });
});

router.post('/school-change-requests/:id', async (req, res) => {
  const { decision, note } = req.body || {};
  if (!['approve', 'reject'].includes(decision)) return fail(res, 400, 'Invalid decision');
  if (decision === 'reject' && (typeof note !== 'string' || !note.trim())) return fail(res, 400, 'Note is required');
  const { data: change, error } = await supabase.from('school_change_requests').select('*').eq('id', req.params.id).maybeSingle();
  if (error) return fail(res, 500, 'Could not load change request'); if (!change) return fail(res, 404, 'Change request not found'); if (change.status !== 'pending') return fail(res, 409, 'Change request is already resolved');
  const { data: result, error: resolveError } = await supabase.rpc('resolve_school_change_request', { p_request_id: change.id, p_actor_id: req.user.id, p_decision: decision, p_note: note?.trim() || null });
  if (resolveError) return fail(res, resolveError.code === 'P0001' ? 409 : resolveError.code === 'P0002' ? 404 : resolveError.code === '22023' ? 400 : 500, resolveError.code === 'P0001' ? 'Change request is already resolved' : resolveError.code === 'P0002' ? 'Change request not found' : resolveError.code === '22023' ? 'Note is required' : 'Could not resolve change request');
  res.json({ data: { id: change.id, status: result } });
});

router.get('/projects', async (req, res) => {
  let q = supabase.from('projects').select('id,title,target_amount,submitted_at,status,schools(name)').order('submitted_at', { ascending: false }); if (req.query.status) q = q.eq('status', req.query.status);
  const { data, error } = await q; if (error) return fail(res, 500, 'Could not load projects');
  res.json({ data: data.map((p) => ({ id: p.id, title: p.title, schoolName: p.schools.name, targetAmount: money(p.target_amount), submittedAt: p.submitted_at, status: p.status })) });
});

router.put('/projects/:projectId/review', async (req, res) => {
  const keys = ['costsReasonable','totalMatchesTarget','pitchClear','mediaQuality','noMisleadingClaims','completionDateRealistic','schoolInGoodStanding'];
  const checks = req.body?.checks || req.body || {}; const note = req.body?.note;
  // Each tick is saved as it's made, so a check that isn't sent is not ticked
  // yet. Approving still needs all seven (projectDecision).
  if (keys.some((key) => !['boolean', 'undefined'].includes(typeof checks[key])) || (note !== undefined && typeof note !== 'string')) return fail(res, 400, 'Review checklist is invalid');
  const values = Object.fromEntries(keys.map((key) => [key, checks[key] === true]));
  const { data, error } = await supabase.from('project_reviews').upsert({ project_id: req.params.projectId, checks: values, note: note || null, reviewer_id: req.user.id, updated_at: new Date().toISOString() }, { onConflict: 'project_id' }).select().maybeSingle();
  if (error) return fail(res, 500, 'Could not save project review');
  const decisionLog = await audit(req.user.id, 'project_review_saved', 'project', req.params.projectId, { checks: values, note: note || null });
  if (decisionLog.error) return fail(res, 500, 'Could not record decision'); res.json({ data });
});

router.get('/projects/:projectId', async (req, res) => {
  const { data: p, error } = await supabase.from('projects').select('*,categories(id,name),schools(id,name,status)').eq('id', req.params.projectId).maybeSingle();
  if (error) return fail(res, 500, 'Could not load project'); if (!p) return fail(res, 404, 'Project not found');
  const [{ data: items }, { data: review }, { data: media }] = await Promise.all([supabase.from('budget_items').select('id,item,quantity,unit_cost').eq('project_id', p.id), supabase.from('project_reviews').select('checks,note').eq('project_id', p.id).maybeSingle(), supabase.from('project_media').select('id,storage_path,type').eq('project_id', p.id).order('sort_order')]);
  const budgetItems = items.map(budgetLine); const budgetTotal = budgetItems.reduce((s, i) => s + i.lineTotal, 0);
  res.json({ data: { project: { id: p.id, slug: p.slug, title: p.title, pitch: p.pitch, category: p.categories?.name || '', targetAmount: money(p.target_amount), targetCompletionDate: p.target_completion_date, status: p.status, submittedAt: p.submitted_at }, school: { id: p.schools.id, name: p.schools.name, status: p.schools.status }, checklist: { checks: review?.checks || {}, note: review?.note || null }, budgetItems, budgetTotal, budgetMatchesTarget: Math.round(budgetTotal * 100) === Number(p.target_amount), media: media.map((m) => ({ id: m.id, url: supabase.storage.from('project-media').getPublicUrl(m.storage_path).data.publicUrl, type: m.type })) } });
});

async function projectDecision(req, res, status, note) {
  const { data: project } = await supabase.from('projects').select('id').eq('id', req.params.projectId).maybeSingle(); if (!project) return fail(res, 404, 'Project not found');
  if (status === 'active') {
    const { data: review } = await supabase.from('project_reviews').select('checks,note').eq('project_id', project.id).maybeSingle();
    const keys = ['costsReasonable','totalMatchesTarget','pitchClear','mediaQuality','noMisleadingClaims','completionDateRealistic','schoolInGoodStanding'];
    if (!review || keys.some((key) => review.checks?.[key] !== true)) return fail(res, 409, 'All seven review checks must pass');
    note = note || review.note;
  }
  const { error } = await supabase.from('projects').update({ status, ...(status === 'active' ? { published_at: new Date().toISOString(), budget_reviewed_at: new Date().toISOString() } : {}) }).eq('id', project.id);
  if (error) return fail(res, 500, 'Could not update project');
  // Upsert: a project can be sent back before any checklist tick was saved, and
  // the school still needs the note. Saved ticks are left as they are.
  const { error: reviewError } = await supabase.from('project_reviews').upsert({ project_id: project.id, note: note || null, decision: status === 'active' ? 'approved' : status, reviewer_id: req.user.id, updated_at: new Date().toISOString() }, { onConflict: 'project_id' });
  if (reviewError) return fail(res, 500, 'Could not save the review note');
  const log = await audit(req.user.id, `project_${status}`, 'project', project.id, { note }); if (log.error) return fail(res, 500, 'Could not record decision');
  res.json({ data: { status, ...(status === 'active' ? { publishedAt: new Date().toISOString() } : {}) } });
}
router.post('/projects/:projectId/approve', (req, res) => projectDecision(req, res, 'active', req.body?.note));
router.post('/projects/:projectId/request-edits', (req, res) => typeof req.body?.note !== 'string' || !req.body.note.trim() ? fail(res, 400, 'Note is required') : projectDecision(req, res, 'changes_requested', req.body.note.trim()));
router.post('/projects/:projectId/decline', (req, res) => typeof req.body?.reason !== 'string' || !req.body.reason.trim() ? fail(res, 400, 'Reason is required') : projectDecision(req, res, 'declined', req.body.reason.trim()));

router.get('/transactions', async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1); let q = supabase.from('contributions').select('id,reference,amount,status,created_at,receipt_sent_at,project_id,projects(title,schools(name))', { count: 'exact' }).order('created_at', { ascending: false });
  if (req.query.status) q = q.eq('status', req.query.status);
  if (req.query.followUp === 'true') { const { data: logs } = await supabase.from('email_log').select('contribution_id').eq('template','school_message').in('status', sentStatuses); const ids = [...new Set(logs.map((r) => r.contribution_id))]; if (!ids.length) return res.json({ data: { totalReceived: 0, totalPledged: 0, items: [], total: 0 } }); q = q.in('id', ids).eq('status','pledged'); }
  const { data, count, error } = await q.range((page - 1) * 10, page * 10 - 1); if (error) return fail(res, 500, 'Could not load transactions');
  const { data: totals } = await supabase.from('contributions').select('amount,status');
  res.json({ data: { totalReceived: money(totals.filter((r) => r.status === 'received').reduce((s,r) => s + Number(r.amount),0)), totalPledged: money(totals.filter((r) => r.status === 'pledged').reduce((s,r) => s + Number(r.amount),0)), items: data.map((r) => ({ id:r.id, reference:r.reference, projectTitle:r.projects.title, schoolName:r.projects.schools.name, amount:money(r.amount), date:r.created_at, status:r.status, receiptSentAt:r.receipt_sent_at })), total:count || 0, page } });
});

router.get('/transactions/:contributionId', async (req, res) => {
  const { data: row, error } = await supabase.from('contributions').select('*,projects(title,schools(name))').eq('id', req.params.contributionId).maybeSingle(); if (error) return fail(res,500,'Could not load transaction'); if (!row) return fail(res,404,'Transaction not found');
  res.json({ data: { id:row.id, reference:row.reference, projectTitle:row.projects.title, schoolName:row.projects.schools.name, amount:money(row.amount), status:row.status, date:row.created_at, receiptSentAt:row.receipt_sent_at, receivedAt:row.received_at, reasons:row.cancel_reason } });
});

router.post('/transactions/:contributionId/mark-received', async (req, res) => {
  if (!req.body?.receivedAt || typeof req.body.note !== 'string' || !req.body.note.trim()) return fail(res,400,'receivedAt and note are required');
  const { data: row } = await supabase.from('contributions').select('id,status').eq('id',req.params.contributionId).maybeSingle(); if (!row) return fail(res,404,'Transaction not found'); if(row.status !== 'pledged') return fail(res,409,'Only pledged contributions can be marked received');
  const { data: updated, error } = await supabase.from('contributions').update({status:'received',received_at:req.body.receivedAt}).eq('id',row.id).eq('status','pledged').select('id').maybeSingle(); if(error) return fail(res,500,'Could not mark transaction received'); if(!updated)return fail(res,409,'Only pledged contributions can be marked received');
  const log = await audit(req.user.id,'mark_received','contribution',row.id,{note:req.body.note.trim(),receivedAt:req.body.receivedAt}); if(log.error) return fail(res,500,'Could not record decision'); res.json({data:{status:'received',receivedAt:req.body.receivedAt,markedBy:req.user.id}});
});

router.post('/transactions/:contributionId/cancel', async (req,res)=>{ if(typeof req.body?.reason!=='string'||!req.body.reason.trim()) return fail(res,400,'Reason is required'); const {data:row}=await supabase.from('contributions').select('id,status').eq('id',req.params.contributionId).maybeSingle(); if(!row) return fail(res,404,'Transaction not found'); if(row.status!=='pledged') return fail(res,409,'Only pledged contributions can be cancelled'); const {error}=await supabase.from('contributions').update({status:'cancelled',cancel_reason:req.body.reason.trim()}).eq('id',row.id); if(error)return fail(res,500,'Could not cancel transaction'); await audit(req.user.id,'cancel_contribution','contribution',row.id,{reason:req.body.reason.trim()}); res.json({data:{status:'cancelled'}}); });
router.post('/transactions/:contributionId/resend-receipt', async(req,res)=>{ const {data:row}=await supabase.from('contributions').select('id').eq('id',req.params.contributionId).maybeSingle(); if(!row)return fail(res,404,'Transaction not found'); const sent=await sendReceipt(row.id); res.json({data:{sentAt:sent?new Date().toISOString():null}}); });

// Notes as the admin app reads them, with the names behind the ids.
async function noteViews(rows) {
  const idsOf = (type) => [...new Set(rows.filter((n) => n.subject_type === type).map((n) => n.subject_id))];
  const lookup = async (table, columns, ids) => {
    if (!ids.length) return new Map();
    const { data, error } = await supabase.from(table).select(columns).in('id', ids);
    if (error) throw error;
    return new Map(data.map((row) => [row.id, row]));
  };
  const [schools, donors, authors] = await Promise.all([
    lookup('schools', 'id,name', idsOf('school')),
    lookup('contributions', 'id,full_name,visibility', idsOf('donor')),
    lookup('profiles', 'id,full_name', [...new Set(rows.map((n) => n.author_id))]),
  ]);
  const subjectName = (n) => {
    if (n.subject_type === 'school') return schools.get(n.subject_id)?.name || 'Deleted school';
    const donor = donors.get(n.subject_id);
    return donor?.visibility === 'public' ? donor.full_name : 'Anonymous Supporter';
  };
  return rows.map((n) => ({ id: n.id, subjectType: n.subject_type, subjectId: n.subject_id, subjectName: subjectName(n), kind: n.kind, body: n.body, followUpDate: n.follow_up_date, isDone: n.is_done, authorName: authors.get(n.author_id)?.full_name || 'Admin', createdAt: n.created_at }));
}

router.get('/notes', async (req, res) => {
  let q = supabase.from('admin_notes').select('*').order('created_at', { ascending: false });
  if (req.query.filter === 'done') q = q.eq('is_done', true);
  if (req.query.filter === 'follow_up_due') q = q.eq('is_done', false).lte('follow_up_date', followUpCutoff());
  const { data, error } = await q;
  if (error) return fail(res, 500, 'Could not load notes');
  res.json({ data: await noteViews(data) });
});

router.post('/notes', async (req, res) => {
  const b = req.body || {};
  if (!['school', 'donor'].includes(b.subjectType) || !['follow_up', 'satisfaction', 'call', 'email', 'site_visit'].includes(b.kind) || typeof b.body !== 'string' || !b.body.trim() || (b.kind === 'follow_up' && !b.followUpDate)) return fail(res, 400, 'Note details are invalid');
  const { data, error } = await supabase.from('admin_notes').insert({ subject_type: b.subjectType, subject_id: b.subjectId, kind: b.kind, body: b.body.trim(), follow_up_date: b.followUpDate || null, author_id: req.user.id }).select().maybeSingle();
  if (error) return fail(res, 500, 'Could not create note');
  res.status(201).json({ data: (await noteViews([data]))[0] });
});

router.patch('/notes/:noteId', async (req, res) => {
  if (typeof req.body?.isDone !== 'boolean') return fail(res, 400, 'isDone must be a boolean');
  const { data, error } = await supabase.from('admin_notes').update({ is_done: req.body.isDone }).eq('id', req.params.noteId).select().maybeSingle();
  if (error) return fail(res, 500, 'Could not update note');
  if (!data) return fail(res, 404, 'Note not found');
  res.json({ data: (await noteViews([data]))[0] });
});

router.get('/note-subjects',async(req,res)=>{const search=String(req.query.search||'').toLowerCase();const [{data:schools},{data:contribs}]=await Promise.all([supabase.from('schools').select('id,name'),supabase.from('contributions').select('id,full_name,visibility').eq('visibility','public')]);res.json({data:[...schools.map(s=>({type:'school',id:s.id,name:s.name})),...contribs.filter(c=>c.full_name?.toLowerCase().includes(search)).map(c=>({type:'donor',id:c.id,name:c.full_name}))].filter(r=>r.name.toLowerCase().includes(search))});});

// Project categories. The public list is GET /public/categories. Names are
// unique whatever their case (categories_name_lower_uidx), hence the 409.
const categoryNameMax = 40;
const uuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const categoryView = (row) => ({ id: row.id, name: row.name, projectCount: row.projects?.[0]?.count ?? 0 });
function categoryName(req, res) {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ') : '';
  if (name && name.length <= categoryNameMax) return name;
  fail(res, 400, name ? `Category name must be ${categoryNameMax} characters or fewer` : 'Category name is required');
  return null;
}

router.get('/categories', async (req, res) => {
  const { data, error } = await supabase.from('categories').select('id,name,projects(count)').order('name');
  if (error) return fail(res, 500, 'Could not load categories');
  res.json({ data: data.map(categoryView) });
});

router.post('/categories', async (req, res) => {
  const name = categoryName(req, res);
  if (!name) return;
  const { data, error } = await supabase.from('categories').insert({ name }).select('id,name').maybeSingle();
  if (error?.code === '23505') return fail(res, 409, 'There is already a category with that name');
  if (error) return fail(res, 500, 'Could not add category');
  const log = await audit(req.user.id, 'create_category', 'category', data.id, { name });
  if (log.error) console.error('Could not record create_category in the audit log');
  res.status(201).json({ data: categoryView(data) });
});

router.patch('/categories/:categoryId', async (req, res) => {
  const name = categoryName(req, res);
  if (!name) return;
  const id = req.params.categoryId;
  if (!uuidPattern.test(id)) return fail(res, 404, 'Category not found');
  const { data: before, error: lookupError } = await supabase.from('categories').select('name').eq('id', id).maybeSingle();
  if (lookupError) return fail(res, 500, 'Could not update category');
  if (!before) return fail(res, 404, 'Category not found');
  const { data, error } = await supabase.from('categories').update({ name }).eq('id', id).select('id,name,projects(count)').maybeSingle();
  if (error?.code === '23505') return fail(res, 409, 'There is already a category with that name');
  if (error) return fail(res, 500, 'Could not update category');
  if (!data) return fail(res, 404, 'Category not found');
  const log = await audit(req.user.id, 'rename_category', 'category', id, { from: before.name, to: name });
  if (log.error) console.error('Could not record rename_category in the audit log');
  res.json({ data: categoryView(data) });
});

// Help and Terms: saving replaces the whole page, and it is public at once
// (GET /public/pages/:slug). The audit log keeps the text it replaced.
router.put('/pages/:slug', async (req, res) => {
  const { slug } = req.params;
  if (!pageSlugs.includes(slug)) return fail(res, 404, 'Page not found');
  const { sections, problem } = readSections(req.body?.sections);
  if (problem) return fail(res, 400, problem);
  const { data: before, error: lookupError } = await supabase.from('site_pages').select('id,sections').eq('slug', slug).maybeSingle();
  if (lookupError || !before) return fail(res, 500, 'Could not save page');
  const { data, error } = await supabase.from('site_pages')
    .update({ sections, updated_by: req.user.id, updated_at: new Date().toISOString() })
    .eq('slug', slug).select('slug,sections,updated_at').maybeSingle();
  if (error || !data) return fail(res, 500, 'Could not save page');
  const log = await audit(req.user.id, 'update_page', 'site_page', before.id, { slug, previous: before.sections });
  if (log.error) console.error('Could not record update_page in the audit log');
  res.json({ data: pageView(data) });
});

export default router;
