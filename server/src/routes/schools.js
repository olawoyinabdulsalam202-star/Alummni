import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { supabase } from '../supabase.js';
import { requireUser, requireRole } from '../middleware/auth.js';
import { getReceiptData } from './contributions.js';
import { sendSchoolMessage } from '../email.js';
import { budgetLine, daysLeft, money, sentStatuses } from '../lib/projects.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 10 } });
router.use('/schools/me', requireUser, requireRole('school'));
const fail = (res, status, message) => res.status(status).json({ error: { message } });
const cleanPitch = (value) => String(value).replace(/<[^>]*>/g, '').replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
  try { const url = new URL(href); return ['http:', 'https:'].includes(url.protocol) ? `[${label}](${url.toString()})` : label; } catch { return label; }
}).slice(0, 5000);
const cleanContribution = (row) => row.visibility === 'anonymous' ? { contributionId: row.id, reference: row.reference, displayName: 'Anonymous Supporter', classSet: null, status: row.status, amount: money(row.amount), date: row.created_at } : { contributionId: row.id, reference: row.reference, displayName: row.full_name, classSet: row.graduation_sets?.label || null, status: row.status, amount: money(row.amount), date: row.created_at };

async function schoolFor(userId) {
  const { data, error } = await supabase.from('schools').select('*').eq('owner_id', userId).maybeSingle();
  return error ? null : data;
}
// Money and giver totals for the dashboard, project list and project page.
async function totalsFor(projectIds) {
  if (!projectIds.length) return new Map();
  const { data, error } = await supabase.from('project_totals').select('project_id, total_received, total_pledged, donor_count').in('project_id', projectIds);
  if (error) throw error;
  return new Map(data.map((row) => [row.project_id, row]));
}
const projectSummary = (p, totals) => ({
  id: p.id, slug: p.slug, title: p.title, status: p.status,
  totalReceived: money(totals?.total_received), totalPledged: money(totals?.total_pledged),
  targetAmount: money(p.target_amount), donorCount: Number(totals?.donor_count || 0),
  daysLeft: daysLeft(p.target_completion_date), targetCompletionDate: p.target_completion_date,
});
async function projectView(projectId, schoolId) {
  const { data: p, error } = await supabase.from('projects').select('*, project_media(id, storage_path, type, sort_order), budget_items(id, item, quantity, unit_cost), project_updates(id, quick_status, note, published_at), project_reviews(note)').eq('id', projectId).eq('school_id', schoolId).maybeSingle();
  if (error) throw error;
  if (!p) return null;
  const totals = await totalsFor([p.id]);
  const review = Array.isArray(p.project_reviews) ? p.project_reviews[0] : p.project_reviews;
  return {
    ...projectSummary(p, totals.get(p.id)),
    categoryId: p.category_id, pitch: p.pitch,
    // While the admin is still reviewing, the note is only the admin's draft.
    reviewerNote: ['changes_requested', 'declined'].includes(p.status) ? review?.note || null : null,
    media: p.project_media.sort((a, b) => a.sort_order - b.sort_order).map((m) => ({ id: m.id, url: supabase.storage.from('project-media').getPublicUrl(m.storage_path).data.publicUrl, type: m.type })),
    budgetItems: p.budget_items.map(budgetLine),
    updates: p.project_updates.sort((a, b) => b.published_at.localeCompare(a.published_at)).map((u) => ({ id: u.id, title: p.title, note: u.note, status: u.quick_status, publishedAt: u.published_at })),
  };
}
const changeRequestColumns = 'id, status, created_at, reason, changes, admin_note';
// The database says "rejected"; the agreed name is "declined".
const changeRequestView = (row) => ({ requestId: row.id, status: row.status === 'rejected' ? 'declined' : row.status, createdAt: row.created_at, reason: row.reason || '', changes: row.changes || [], adminNote: row.admin_note });
const isSentEmail = (m) => m.sender === 'school' && sentStatuses.includes(m.delivery_status);
// "To email": pledges still waiting that the school hasn't emailed, newest first.
async function pledgesToEmail(projectIds) {
  const { data, error } = await supabase.from('contributions').select('id, pledge_messages(sender, delivery_status)').in('project_id', projectIds).eq('status', 'pledged').order('created_at', { ascending: false });
  if (error) throw error;
  return data.filter((row) => !row.pledge_messages.some(isSentEmail)).map((row) => row.id);
}
async function ownedContribution(id, schoolId) {
  const { data, error } = await supabase.from('contributions').select('*, projects!inner(school_id, title, schools(name)), graduation_sets(label)').eq('id', id).eq('projects.school_id', schoolId).maybeSingle();
  return error ? null : data;
}
async function writeAudit(actor, action, type, id, details = {}) {
  return supabase.from('audit_log').insert({ actor_id: actor, action, target_type: type, target_id: id, details });
}

router.get('/schools/me', async (req, res) => {
  const school = await schoolFor(req.user.id);
  if (!school) return fail(res, 404, 'School not found');
  const { data: change } = await supabase.from('school_change_requests').select(changeRequestColumns).eq('school_id', school.id).neq('status', 'withdrawn').order('created_at', { ascending: false }).limit(1).maybeSingle();
  res.json({ data: { id: school.id, name: school.name, logoUrl: school.logo_url, address: school.address, city: school.city, contactPerson: { fullName: school.contact_name, role: school.contact_role, email: school.contact_email, phone: school.contact_phone }, status: school.status, firstSetYear: school.first_set_year, lastSetYear: school.last_set_year, latestChangeRequest: change ? changeRequestView(change) : null } });
});

router.patch('/schools/me', async (req, res) => {
  const body = req.body || {};
  if (Object.keys(body).some((key) => !['firstSetYear', 'lastSetYear'].includes(key)) || !Object.hasOwn(body, 'firstSetYear') || !Object.hasOwn(body, 'lastSetYear')) return fail(res, 400, 'Only graduation years can be updated here');
  const school = await schoolFor(req.user.id);
  if (!school) return fail(res, 404, 'School not found');
  const first = body.firstSetYear ?? null; const last = body.lastSetYear ?? null;
  const year = new Date().getFullYear();
  if ((first === null) !== (last === null) || (first !== null && (!Number.isInteger(first) || !Number.isInteger(last) || first < 1950 || first > last || last > year))) return fail(res, 400, 'Enter a valid graduation year range');
  const { error } = await supabase.from('schools').update({ first_set_year: first, last_set_year: last, updated_at: new Date().toISOString() }).eq('id', school.id);
  if (error) return fail(res, 500, 'Could not update graduation years');
  if (first !== null) {
    const years = Array.from({ length: last - first + 1 }, (_, index) => last - index);
    const { data: existing, error: setError } = await supabase.from('graduation_sets').select('year').eq('school_id', school.id);
    if (setError) return fail(res, 500, 'Could not update graduation sets');
    const missing = years.filter((y) => !existing.some((set) => set.year === y)).map((y) => ({ school_id: school.id, year: y, label: `'${String(y).slice(-2)} Set` }));
    if (missing.length) { const { error: insertError } = await supabase.from('graduation_sets').insert(missing); if (insertError) return fail(res, 500, 'Could not create graduation sets'); }
    const { data: used, error: usedError } = await supabase.from('contributions').select('graduation_set_id').not('graduation_set_id', 'is', null);
    if (usedError) return fail(res, 500, 'Could not update graduation sets');
    const usedIds = new Set(used.map((item) => item.graduation_set_id));
  }
  const years = first === null ? [] : Array.from({ length: last - first + 1 }, (_, index) => last - index);
  const { data: used, error: usedError } = await supabase.from('contributions').select('graduation_set_id').not('graduation_set_id', 'is', null);
  if (usedError) return fail(res, 500, 'Could not update graduation sets');
  const usedIds = new Set(used.map((item) => item.graduation_set_id));
  const { data: oldSets } = await supabase.from('graduation_sets').select('id, year').eq('school_id', school.id);
  const remove = oldSets.filter((set) => !years.includes(set.year) && !usedIds.has(set.id)).map((set) => set.id);
  if (remove.length) await supabase.from('graduation_sets').delete().in('id', remove);
  res.json({ data: { firstSetYear: first, lastSetYear: last } });
});

router.get('/schools/me/verification-status', async (req, res) => {
  const school = await schoolFor(req.user.id);
  if (!school) return fail(res, 404, 'School not found');
  res.json({ data: { status: school.status, reviewerNote: school.reviewer_note } });
});

router.post('/schools/me/documents', upload.array('files', 10), async (req, res) => {
  const school = await schoolFor(req.user.id); if (!school) return fail(res, 404, 'School not found');
  const files = req.files || [];
  // One docType for every file, or one per file in the same order (Register
  // sends all three documents together).
  const sent = [].concat(req.body?.docType ?? []);
  const docTypes = sent.length === 1 ? files.map(() => sent[0]) : sent;
  if (!files.length || docTypes.length !== files.length || docTypes.some((type) => !['registration_certificate', 'accreditation', 'proof_of_address'].includes(type))) return fail(res, 400, 'Choose a document type and file');
  if (files.some((f) => { const ext = f.originalname.toLowerCase().split('.').pop(); return !((ext === 'pdf' && f.mimetype === 'application/pdf') || (ext === 'docx' && f.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')); })) return fail(res, 400, 'Only PDF and DOCX files are accepted');
  const saved = [];
  for (const [index, file] of files.entries()) {
    const path = `${school.id}/${randomUUID()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const { error: storageError } = await supabase.storage.from('school-documents').upload(path, file.buffer, { contentType: file.mimetype, upsert: false });
    if (storageError) return fail(res, 500, 'Could not upload document');
    const { data, error } = await supabase.from('school_documents').insert({ school_id: school.id, doc_type: docTypes[index], storage_path: path, file_name: file.originalname, size_bytes: file.size, is_valid: false }).select('id,doc_type,file_name,size_bytes').maybeSingle();
    if (error) return fail(res, 500, 'Could not save document'); saved.push({ id: data.id, docType: data.doc_type, fileName: data.file_name, size: data.size_bytes });
  }
  // A new file replaces the earlier one of its type. Approval needs every
  // document valid, so a rejected copy left behind would block it.
  const { data: replaced, error: replaceError } = await supabase.from('school_documents').delete().eq('school_id', school.id)
    .in('doc_type', docTypes).not('id', 'in', `(${saved.map((d) => d.id).join(',')})`).select('storage_path');
  if (replaceError) return fail(res, 500, 'Could not replace the earlier document');
  if (replaced.length) {
    const { error: removeError } = await supabase.storage.from('school-documents').remove(replaced.map((d) => d.storage_path));
    if (removeError) console.error('Could not remove replaced school documents from storage');
  }
  const { error: schoolUpdateError } = await supabase.from('schools').update({ status: 'pending', reviewer_note: null }).eq('id', school.id);
  if (schoolUpdateError) return fail(res, 500, 'Could not update school verification status');
  res.status(201).json({ data: saved });
});

router.get('/schools/me/projects', async (req, res) => {
  const school = await schoolFor(req.user.id); if (!school) return fail(res, 404, 'School not found');
  let q = supabase.from('projects').select('id,slug,title,status,target_amount,target_completion_date').eq('school_id', school.id).order('created_at', { ascending: false }); if (req.query.status) q = q.eq('status', req.query.status);
  const { data, error } = await q; if (error) return fail(res, 500, 'Could not load projects');
  const totals = await totalsFor(data.map((p) => p.id));
  res.json({ data: data.map((p) => projectSummary(p, totals.get(p.id))) });
});

router.post('/schools/me/projects', async (req,res)=>{const school=await schoolFor(req.user.id);if(!school)return fail(res,404,'School not found');const b=req.body||{};if(typeof b.title!=='string'||!b.title.trim()||!b.categoryId||!Number.isFinite(Number(b.targetAmount))||Number(b.targetAmount)<=0||typeof b.pitch!=='string')return fail(res,400,'Project details are invalid');const slug=`${b.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')}-${randomUUID().slice(0,8)}`;const {data,error}=await supabase.from('projects').insert({school_id:school.id,slug,title:b.title.trim(),category_id:b.categoryId,target_amount:Math.round(Number(b.targetAmount)*100),target_completion_date:b.targetCompletionDate||null,pitch:cleanPitch(b.pitch),status:'draft'}).select('id,status').maybeSingle();if(error)return fail(res,400,'Could not create project');res.status(201).json({data:{projectId:data.id,status:data.status}});});

router.get('/schools/me/projects/:projectId', async (req, res) => {
  const school = await schoolFor(req.user.id);
  const project = school && await projectView(req.params.projectId, school.id);
  if (!project) return fail(res, 404, 'Project not found');
  res.json({ data: project });
});

router.post('/schools/me/projects/:projectId/media', upload.array('files', 10), async (req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id,status').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');if(!['draft','changes_requested'].includes(p.status))return fail(res,409,'Only draft projects can be edited');const files=req.files||[];if(!files.length)return fail(res,400,'Choose at least one file');const result=[];for(const file of files){const type=file.mimetype.startsWith('video/')?'video':file.mimetype.startsWith('image/')?'image':null;if(!type)return fail(res,400,'Only image and video files are accepted');const path=`${school.id}/${p.id}/${randomUUID()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g,'_')}`;const {error:uploadError}=await supabase.storage.from('project-media').upload(path,file.buffer,{contentType:file.mimetype});if(uploadError)return fail(res,500,'Could not upload media');const {data,error}=await supabase.from('project_media').insert({project_id:p.id,storage_path:path,type}).select('id,type').maybeSingle();if(error)return fail(res,500,'Could not save media');result.push({id:data.id,type:data.type,url:supabase.storage.from('project-media').getPublicUrl(path).data.publicUrl});}res.status(201).json({data:result});});

router.delete('/schools/me/projects/:projectId/media/:mediaId',async(req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id,status').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');if(!['draft','changes_requested'].includes(p.status))return fail(res,409,'Only draft projects can be edited');const {data:item}=await supabase.from('project_media').select('id,storage_path').eq('id',req.params.mediaId).eq('project_id',p.id).maybeSingle();if(!item)return fail(res,404,'Media not found');const {error}=await supabase.from('project_media').delete().eq('id',item.id);if(error)return fail(res,500,'Could not delete media');await supabase.storage.from('project-media').remove([item.storage_path]);res.json({data:{ok:true}});});

router.post('/schools/me/logo',upload.single('file'),async(req,res)=>{const school=await schoolFor(req.user.id);if(!school)return fail(res,404,'School not found');const file=req.file;if(!file||!file.mimetype.startsWith('image/'))return fail(res,400,'Choose an image file');const path=`${school.id}/${randomUUID()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g,'_')}`;const {error}=await supabase.storage.from('school-logos').upload(path,file.buffer,{contentType:file.mimetype,upsert:true});if(error)return fail(res,500,'Could not upload logo');const logoUrl=supabase.storage.from('school-logos').getPublicUrl(path).data.publicUrl;const {error:updateError}=await supabase.from('schools').update({logo_url:logoUrl}).eq('id',school.id);if(updateError)return fail(res,500,'Could not save logo');res.json({data:{logoUrl}});});

router.get('/schools/me/projects/:projectId/updates',async(req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id,title').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');const {data,error}=await supabase.from('project_updates').select('id,quick_status,note,published_at').eq('project_id',p.id).order('published_at',{ascending:false});if(error)return fail(res,500,'Could not load updates');res.json({data:data.map(u=>({id:u.id,title:p.title,note:u.note,status:u.quick_status,publishedAt:u.published_at}))});});

router.get('/schools/me/projects/:projectId/donors',async(req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');const {data,error}=await supabase.from('contributions').select('id,reference,visibility,full_name,receipt_email,amount,created_at,status').eq('project_id',p.id).order('created_at',{ascending:false});if(error)return fail(res,500,'Could not load donors');res.json({data:data.map(c=>c.visibility==='anonymous'?{contributionId:c.id,name:'Anonymous Supporter',email:null,amount:money(c.amount),date:c.created_at,status:c.status,isAnonymous:true}:{contributionId:c.id,name:c.full_name,email:c.receipt_email,amount:money(c.amount),date:c.created_at,status:c.status,isAnonymous:false})});});

router.patch('/schools/me/projects/:projectId',async(req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id,status').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');if(!['draft','changes_requested'].includes(p.status))return fail(res,409,'Only draft projects can be edited');const b=req.body||{};const allowed=['title','categoryId','targetAmount','targetCompletionDate','pitch','headline','priority','storyTitle','tagline','impact'];if(Object.keys(b).some(k=>!allowed.includes(k)))return fail(res,400,'Project fields are invalid');const mapping={title:'title',categoryId:'category_id',targetAmount:'target_amount',targetCompletionDate:'target_completion_date',pitch:'pitch',headline:'headline',priority:'priority',storyTitle:'story_title',tagline:'tagline',impact:'impact'};const updates=Object.fromEntries(Object.entries(b).map(([k,v])=>[mapping[k],k==='targetAmount'?Math.round(Number(v)*100):k==='pitch'?cleanPitch(v):v]));const {error}=await supabase.from('projects').update(updates).eq('id',p.id);if(error)return fail(res,400,'Could not update project');res.json({data:await projectView(p.id,school.id)});});

router.put('/schools/me/projects/:projectId/budget-items',async(req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id,status').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');if(!['draft','changes_requested'].includes(p.status))return fail(res,409,'Only draft projects can be edited');if(!Array.isArray(req.body)||req.body.some(i=>typeof i.item!=='string'||!Number.isFinite(Number(i.quantity))||Number(i.quantity)<=0||!Number.isFinite(Number(i.cost??i.unitCost))||Number(i.cost??i.unitCost)<0))return fail(res,400,'Budget items are invalid');await supabase.from('budget_items').delete().eq('project_id',p.id);const records=req.body.map(i=>({project_id:p.id,item:i.item.trim(),quantity:Number(i.quantity),unit_cost:Math.round(Number(i.cost??i.unitCost)*100)}));if(records.length){const {error}=await supabase.from('budget_items').insert(records);if(error)return fail(res,400,'Could not save budget items');}const total=records.reduce((s,i)=>s+i.quantity*i.unit_cost,0);res.json({data:{items:records.map(budgetLine),total:money(total)}});});

router.post('/schools/me/projects/:projectId/submit',async(req,res)=>{const school=await schoolFor(req.user.id);const {data:p}=school?await supabase.from('projects').select('id,status,target_amount').eq('id',req.params.projectId).eq('school_id',school.id).maybeSingle():{data:null};if(!p)return fail(res,404,'Project not found');if(!['draft','changes_requested'].includes(p.status))return fail(res,409,'Project cannot be submitted');const {data:items}=await supabase.from('budget_items').select('quantity,unit_cost').eq('project_id',p.id);const sum=(items||[]).reduce((s,i)=>s+Number(i.quantity)*Number(i.unit_cost),0);if(!items?.length||Math.round(sum)!==Number(p.target_amount))return fail(res,400,`Budget lines add up to NGN ${money(sum).toLocaleString('en-NG')} but the target is NGN ${money(p.target_amount).toLocaleString('en-NG')}`);const {error}=await supabase.from('projects').update({status:'pending_review',submitted_at:new Date().toISOString()}).eq('id',p.id);if(error)return fail(res,500,'Could not submit project');res.json({data:{status:'pending_review'}});});

router.post('/schools/me/projects/:projectId/updates', async (req, res) => {
  const school = await schoolFor(req.user.id);
  const { data: project } = school ? await supabase.from('projects').select('id,status').eq('id', req.params.projectId).eq('school_id', school.id).maybeSingle() : { data: null };
  if (!project) return fail(res, 404, 'Project not found');
  if (!['active', 'completed'].includes(project.status)) return fail(res, 409, 'Updates are only allowed on active projects');
  const body = req.body || {};
  if (!['foundation_laid','work_started','equipment_delivered','completed'].includes(body.quickStatus) || typeof body.note !== 'string' || !body.note.trim()) return fail(res, 400, 'Update details are invalid');
  if (body.mediaIds !== undefined && (!Array.isArray(body.mediaIds) || body.mediaIds.some((id) => typeof id !== 'string'))) return fail(res, 400, 'Update media is invalid');
  const mediaIds = body.mediaIds || [];
  let mediaPaths = [];
  if (mediaIds.length) {
    const prefix = `${school.id}/${project.id}/updates/`;
    if (mediaIds.some((path) => !path.startsWith(prefix) || path.includes('..'))) return fail(res, 400, 'Update media is invalid');
    const { data: files, error: listError } = await supabase.storage.from('project-media').list(prefix);
    if (listError) return fail(res, 500, 'Could not validate update media');
    const available = new Set((files || []).map((file) => `${prefix}${file.name}`));
    if (mediaIds.some((path) => !available.has(path))) return fail(res, 400, 'Update media is invalid');
    mediaPaths = mediaIds;
  }
  const { data: update, error } = await supabase.from('project_updates').insert({ project_id: project.id, quick_status: body.quickStatus, note: body.note.trim(), notify_donors: Boolean(body.notifyDonors), author_id: req.user.id }).select('id,published_at').maybeSingle();
  if (error) return fail(res, 500, 'Could not create update');
  if (mediaPaths.length) {
    const rows = mediaPaths.map((path) => ({ update_id: update.id, storage_path: path, type: /\.(mp4|mov|webm|m4v)$/i.test(path) ? 'video' : 'image' }));
    const { error: mediaError } = await supabase.from('project_update_media').insert(rows);
    if (mediaError) {
      await supabase.from('project_updates').delete().eq('id', update.id);
      return fail(res, 500, 'Could not associate update media');
    }
  }
  res.status(201).json({ data: { updateId: update.id, publishedAt: update.published_at } });
});

router.post('/schools/me/projects/:projectId/updates/media', upload.array('files', 10), async (req, res) => {
  const school = await schoolFor(req.user.id);
  if (!school) return fail(res, 404, 'School not found');
  const { data: project, error: projectError } = await supabase.from('projects').select('id,status').eq('id', req.params.projectId).eq('school_id', school.id).maybeSingle();
  if (projectError) return fail(res, 500, 'Could not load project');
  if (!project) return fail(res, 404, 'Project not found');
  if (!['active', 'completed'].includes(project.status)) return fail(res, 409, 'Updates are only allowed on active projects');
  const files = req.files || [];
  if (!files.length) return fail(res, 400, 'Choose at least one file');
  if (files.some((file) => !file.mimetype.startsWith('image/') && !file.mimetype.startsWith('video/'))) return fail(res, 400, 'Only image and video files are accepted');
  const saved = [];
  for (const file of files) {
    const type = file.mimetype.startsWith('video/') ? 'video' : 'image';
    const path = `${school.id}/${project.id}/updates/${randomUUID()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const { error: storageError } = await supabase.storage.from('project-media').upload(path, file.buffer, { contentType: file.mimetype });
    if (storageError) return fail(res, 500, 'Could not upload update media');
    saved.push({ id: path, type, url: supabase.storage.from('project-media').getPublicUrl(path).data.publicUrl });
  }
  res.status(201).json({ data: saved });
});

router.get('/schools/me/dashboard', async (req, res) => {
  const school = await schoolFor(req.user.id);
  if (!school) return fail(res, 404, 'School not found');
  const { data: projects, error } = await supabase.from('projects').select('id, status').eq('school_id', school.id);
  if (error) return fail(res, 500, 'Could not load dashboard');
  const ids = projects.map((p) => p.id);
  const { data: pledges, error: pledgeError } = ids.length ? await supabase.from('contributions').select('id, amount, status').in('project_id', ids) : { data: [], error: null };
  if (pledgeError) return fail(res, 500, 'Could not load dashboard');
  res.json({ data: { completedProjects: projects.filter((p) => p.status === 'completed').length, activeProjects: projects.filter((p) => p.status === 'active').length, totalReceived: money(pledges.filter((p) => p.status === 'received').reduce((s, p) => s + Number(p.amount), 0)), totalPledged: money(pledges.filter((p) => p.status === 'pledged').reduce((s, p) => s + Number(p.amount), 0)), donorCount: new Set(pledges.filter((p) => p.status === 'received').map((p) => p.id)).size } });
});

router.get('/schools/me/donations', async (req, res) => {
  const school = await schoolFor(req.user.id); if (!school) return fail(res, 404, 'School not found');
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const { data: projects } = await supabase.from('projects').select('id').eq('school_id', school.id);
  const ids = projects.map((p) => p.id);
  if (!ids.length) return res.json({ data: { items: [], total: 0 } });
  const { data, count, error } = await supabase.from('contributions').select('id, reference, amount, full_name, visibility, status, created_at, graduation_sets(label)', { count: 'exact' }).in('project_id', ids).order('created_at', { ascending: false }).range((page - 1) * 20, page * 20 - 1);
  if (error) return fail(res, 500, 'Could not load donations');
  res.json({ data: { items: data.map(cleanContribution), total: count || 0 } });
});

router.post('/schools/me/contributions/:contributionId/mark-received', async (req, res) => {
  const school = await schoolFor(req.user.id); const row = school && await ownedContribution(req.params.contributionId, school.id);
  if (!row) return fail(res, 404, 'Contribution not found');
  if (row.status !== 'pledged') return fail(res, 409, 'Only pledged contributions can be marked received');
  if (!req.body?.receivedAt || typeof req.body.note !== 'string' || !req.body.note.trim()) return fail(res, 400, 'receivedAt and note are required');
  const { data: updated, error } = await supabase.from('contributions').update({ status: 'received', received_at: req.body.receivedAt, updated_at: new Date().toISOString() }).eq('id', row.id).eq('status', 'pledged').select('id').maybeSingle();
  if (error) return fail(res, 500, 'Could not mark contribution received'); if (!updated) return fail(res, 409, 'Only pledged contributions can be marked received');
  const audit = await writeAudit(req.user.id, 'mark_received', 'contribution', row.id, { note: req.body.note.trim(), receivedAt: req.body.receivedAt });
  if (audit.error) return fail(res, 500, 'Could not record decision');
  res.json({ data: { status: 'received', receivedAt: req.body.receivedAt } });
});

router.post('/schools/me/contributions/:contributionId/cancel', async (req, res) => {
  const school = await schoolFor(req.user.id); const row = school && await ownedContribution(req.params.contributionId, school.id);
  if (!row) return fail(res, 404, 'Contribution not found');
  if (row.status !== 'pledged') return fail(res, 409, 'Only pledged contributions can be cancelled');
  if (typeof req.body?.reason !== 'string' || !req.body.reason.trim()) return fail(res, 400, 'Reason is required');
  const { error } = await supabase.from('contributions').update({ status: 'cancelled', cancel_reason: req.body.reason.trim() }).eq('id', row.id).eq('status', 'pledged');
  if (error) return fail(res, 500, 'Could not cancel contribution');
  const audit = await writeAudit(req.user.id, 'cancel_contribution', 'contribution', row.id, { reason: req.body.reason.trim() });
  if (audit.error) return fail(res, 500, 'Could not record decision');
  res.json({ data: { status: 'cancelled' } });
});

router.get('/schools/me/inbox/to-email-count', async (req, res) => {
  const school = await schoolFor(req.user.id); const { data: projects } = school ? await supabase.from('projects').select('id').eq('school_id', school.id) : { data: [] };
  const ids = (projects || []).map((p) => p.id); if (!ids.length) return res.json({ data: { toEmail: 0 } });
  res.json({ data: { toEmail: (await pledgesToEmail(ids)).length } });
});

router.get('/schools/me/inbox', async (req, res) => {
  const school = await schoolFor(req.user.id); const { data: projects } = school ? await supabase.from('projects').select('id, title').eq('school_id', school.id) : { data: [] };
  const ids = (projects || []).map((p) => p.id); if (!ids.length) return res.json({ data: { items: [], total: 0 } });
  let q = supabase.from('contributions').select('id, reference, project_id, amount, visibility, full_name, status, created_at, pledge_messages(body, sender, created_at, read_by_school_at, delivery_status)', { count: 'exact' }).in('project_id', ids).order('created_at', { ascending: false });
  if (req.query.status) q = q.eq('status', req.query.status);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const from = (page - 1) * 20;
  let toEmailTotal = null;
  if (req.query.toEmail === 'true') {
    const waiting = await pledgesToEmail(ids);
    toEmailTotal = waiting.length;
    q = q.in('id', waiting.slice(from, from + 20));
  } else q = q.range(from, from + 19);
  const { data, count, error } = await q;
  if (error) return fail(res, 500, 'Could not load inbox');
  const byId = new Map(projects.map((p) => [p.id, p.title]));
  res.json({ data: { items: data.map((row) => { const messages = (row.pledge_messages || []).sort((a, b) => a.created_at.localeCompare(b.created_at)); const emails = messages.filter(isSentEmail); const last = messages.at(-1); const preview = row.visibility === 'anonymous' && last?.sender === 'donor' ? 'Anonymous Supporter sent a reply through Alumni Fund.' : last?.body?.slice(0, 160) || ''; return { contributionId: row.id, reference: row.reference, projectTitle: byId.get(row.project_id), donorDisplayName: row.visibility === 'anonymous' ? 'Anonymous Supporter' : row.full_name, amount: money(row.amount), status: row.status, createdAt: row.created_at, emailsSent: emails.length, lastEmailPreview: emails.at(-1)?.body.slice(0, 160) || null, lastEmailAt: emails.at(-1)?.created_at || null, lastMessagePreview: preview, lastMessageAt: last?.created_at || row.created_at, unreadCount: messages.filter((m) => !m.read_by_school_at).length }; }), total: toEmailTotal ?? count ?? 0 } });
});

router.get('/schools/me/inbox/:contributionId', async (req, res, next) => {
  if (req.params.contributionId === 'unread-count') return next();
  const school = await schoolFor(req.user.id); const row = school && await ownedContribution(req.params.contributionId, school.id);
  if (!row) return fail(res, 404, 'Contribution not found');
  const { data: messages, error } = await supabase.from('pledge_messages').select('id, sender, subject, body, created_at, delivery_status').eq('contribution_id', row.id).order('created_at');
  if (error) return fail(res, 500, 'Could not load conversation');
  // What the school wrote; `messages` also has receipts and donor replies.
  const emails = messages.filter((m) => m.sender === 'school').map((m) => ({ id: m.id, subject: m.subject || '', body: m.body, sentAt: m.created_at, deliveryStatus: m.delivery_status }));
  res.json({ data: { emails, receipt: { reference: row.reference, amount: money(row.amount), projectTitle: row.projects.title, donorDisplayName: row.visibility === 'anonymous' ? 'Anonymous Supporter' : row.full_name, dedication: row.visibility === 'anonymous' ? null : row.dedication, createdAt: row.created_at, status: row.status }, messages: messages.map((m) => ({ id: m.id, from: m.sender, subject: row.visibility === 'anonymous' && m.sender === 'donor' ? 'Reply from Anonymous Supporter' : m.subject, body: row.visibility === 'anonymous' && m.sender === 'donor' ? 'Anonymous Supporter sent a reply through Alumni Fund.' : m.body, sentAt: m.created_at, deliveryStatus: m.delivery_status })) } });
});

router.get('/schools/me/inbox/:contributionId/receipt.pdf', async (req, res) => {
  const school = await schoolFor(req.user.id); const row = school && await ownedContribution(req.params.contributionId, school.id);
  if (!row) return fail(res, 404, 'Receipt not found');
  const data = await getReceiptData(row.reference, true, school.id); const { receiptPdf } = await import('../receipts.js');
  res.type('application/pdf').set('Content-Disposition', `attachment; filename="Receipt_${row.reference}.pdf"`).send(await receiptPdf(data, { schoolCopy: true }));
});

router.patch('/schools/me/inbox/:contributionId/read', async (req, res) => {
  const school = await schoolFor(req.user.id); const row = school && await ownedContribution(req.params.contributionId, school.id);
  if (!row) return fail(res, 404, 'Conversation not found');
  const { error } = await supabase.from('pledge_messages').update({ read_by_school_at: new Date().toISOString() }).eq('contribution_id', row.id).neq('sender', 'school').is('read_by_school_at', null);
  if (error) return fail(res, 500, 'Could not mark conversation read');
  res.json({ data: { unreadCount: 0 } });
});

router.post('/schools/me/inbox/:contributionId/emails', async (req, res) => {
  const school = await schoolFor(req.user.id); const row = school && await ownedContribution(req.params.contributionId, school.id);
  if (!row) return fail(res, 404, 'Conversation not found'); if (row.status === 'cancelled') return fail(res, 409, 'Cancelled pledges cannot be emailed');
  if (typeof req.body?.subject !== 'string' || !req.body.subject.trim() || typeof req.body?.body !== 'string' || !req.body.body.trim()) return fail(res, 400, 'Subject and message are required');
  const result = await sendSchoolMessage({ to: row.receipt_email, subject: req.body.subject.trim(), body: req.body.body.trim(), contributionId: row.id, replyToken: row.reply_token });
  const { data, error } = await supabase.from('pledge_messages').insert({ contribution_id: row.id, sender: 'school', subject: req.body.subject.trim(), body: req.body.body.trim(), email_message_id: result.id, delivery_status: result.sent ? 'sent' : 'failed' }).select('id, created_at, delivery_status').maybeSingle();
  if (error) return fail(res, 500, 'Could not save message');
  res.status(201).json({ data: { id: data.id, sentAt: data.created_at, deliveryStatus: data.delivery_status } });
});

router.get('/schools/me/inbox/unread-count', async (req, res) => {
  const school = await schoolFor(req.user.id); const { data: projects } = school ? await supabase.from('projects').select('id').eq('school_id', school.id) : { data: [] };
  const ids = (projects || []).map((p) => p.id); if (!ids.length) return res.json({ data: { unread: 0 } });
  const { data: contributions, error: contributionsError } = await supabase.from('contributions').select('id').in('project_id', ids);
  if (contributionsError) return fail(res, 500, 'Could not load unread count');
  const contributionIds = (contributions || []).map((row) => row.id); if (!contributionIds.length) return res.json({ data: { unread: 0 } });
  const { count, error } = await supabase.from('pledge_messages').select('id', { count: 'exact', head: true }).in('contribution_id', contributionIds).eq('sender', 'donor').is('read_by_school_at', null);
  if (error) return fail(res, 500, 'Could not load unread count');
  res.json({ data: { unread: count || 0 } });
});

router.get('/schools/me/donors', async (req, res) => {
  const school = await schoolFor(req.user.id); const { data: projects } = school ? await supabase.from('projects').select('id').eq('school_id', school.id) : { data: [] };
  const ids = (projects || []).map((p) => p.id); if (!ids.length) return res.json({ data: [] });
  const { data, error } = await supabase.from('contributions').select('id, full_name, visibility, amount, created_at, graduation_sets(label), project_id').eq('status', 'received').in('project_id', ids).neq('visibility', 'anonymous').order('created_at', { ascending: false });
  if (error) return fail(res, 500, 'Could not load donors');
  const grouped = new Map();
  for (const row of data) { const key = `${row.full_name}:${row.graduation_sets?.label || ''}`; const donor = grouped.get(key) || { donorKey: key, name: row.full_name, classSet: row.graduation_sets?.label || null, totalGiven: 0, lastGiftAt: row.created_at, lastContributionId: row.id, canContact: true }; donor.totalGiven += money(row.amount); grouped.set(key, donor); }
  const search = String(req.query.search || '').trim().toLowerCase();
  res.json({ data: [...grouped.values()].filter((d) => !search || `${d.name} ${d.classSet || ''}`.toLowerCase().includes(search)) });
});

router.post('/schools/me/change-requests', async (req, res) => {
  const school = await schoolFor(req.user.id); if (!school) return fail(res, 404, 'School not found');
  const b = req.body || {}; const fields = [['name', 'name'], ['address', 'address'], ['contactPerson.fullName', 'contact_name'], ['contactPerson.role', 'contact_role'], ['contactPerson.email', 'contact_email'], ['contactPerson.phone', 'contact_phone']];
  const changes = fields.map(([input, column]) => { const value = input.startsWith('contactPerson.') ? b.contactPerson?.[input.split('.')[1]] : b[input]; return typeof value === 'string' && value.trim() !== String(school[column] || '') ? { field: input === 'contactPerson.fullName' ? 'contactName' : input === 'contactPerson.role' ? 'contactRole' : input === 'contactPerson.email' ? 'email' : input === 'contactPerson.phone' ? 'phone' : input, from: school[column], to: value.trim() } : null; }).filter(Boolean);
  if (!changes.length) return fail(res, 400, 'No changes to submit');
  const nameChange = changes.some((c) => c.field === 'name'); if (nameChange && (typeof b.reason !== 'string' || !b.reason.trim())) return fail(res, 400, 'Reason is required for a name change');
  const { data: pending } = await supabase.from('school_change_requests').select('id').eq('school_id', school.id).eq('status', 'pending').maybeSingle();
  if (pending) await supabase.from('school_change_requests').update({ status: 'withdrawn', resolved_at: new Date().toISOString(), resolved_by: req.user.id }).eq('id', pending.id);
  const { data, error } = await supabase.from('school_change_requests').insert({ school_id: school.id, field: nameChange ? 'name' : changes[0].field, new_value: changes[0].to, changes, reason: b.reason?.trim() || null }).select(changeRequestColumns).maybeSingle();
  if (error) return fail(res, 500, 'Could not submit change request');
  res.status(201).json({ data: changeRequestView(data) });
});

router.delete('/schools/me/change-requests/:requestId', async (req, res) => {
  const school = await schoolFor(req.user.id); const { data: change } = school ? await supabase.from('school_change_requests').select('id, status').eq('id', req.params.requestId).eq('school_id', school.id).maybeSingle() : { data: null };
  if (!change) return fail(res, 404, 'Change request not found'); if (change.status !== 'pending') return fail(res, 409, 'Only pending requests can be withdrawn');
  const { error } = await supabase.from('school_change_requests').update({ status: 'withdrawn', resolved_at: new Date().toISOString(), resolved_by: req.user.id }).eq('id', change.id);
  if (error) return fail(res, 500, 'Could not withdraw request'); res.json({ data: { status: 'withdrawn' } });
});

export default router;
