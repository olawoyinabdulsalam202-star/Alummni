import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { supabase } from '../supabase.js';
import { receiptPdf } from '../receipts.js';
import { sendReceipt } from '../email.js';

const router = Router();
const fail = (res, status, message) => res.status(status).json({ error: { message } });
const money = (value) => Number(value || 0) / 100;
const visible = (row) => row.visibility === 'anonymous' ? 'Anonymous Supporter' : row.full_name;
const contributionLimit = rateLimit({ windowMs: Math.max(1000, Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000), limit: 20, standardHeaders: true, legacyHeaders: false, handler: (req, res) => fail(res, 429, 'Too many pledge attempts') });

async function receipt(reference, schoolCopy = false, schoolId = null) {
  const { data: row, error } = await supabase.from('contributions').select('id, reference, amount, visibility, full_name, receipt_email, dedication, status, created_at, project_id, projects(title, school_id, schools(name)), graduation_sets(label)').eq('reference', reference).maybeSingle();
  if (error || !row || (schoolId && row.projects.school_id !== schoolId)) return null;
  return { id: row.id, reference: row.reference, amount: money(row.amount), visibleAs: visible(row), projectTitle: row.projects.title, schoolName: row.projects.schools.name, status: row.status, createdAt: row.created_at, visibility: row.visibility, dedication: row.visibility === 'anonymous' ? null : row.dedication, ...(schoolCopy ? { classSet: row.visibility === 'public' ? row.graduation_sets?.label || null : null, giverEmail: row.visibility === 'public' ? row.receipt_email : null } : {}) };
}

router.post('/contributions', contributionLimit, async (req, res) => {
  const body = req.body || {};
  if (typeof body.projectId !== 'string' || !['public', 'anonymous'].includes(body.visibility) || !Number.isFinite(Number(body.amount)) || Number(body.amount) <= 0 || typeof body.receiptEmail !== 'string' || !body.receiptEmail.trim()) return fail(res, 400, 'Enter a valid pledge');
  const amount = Math.round(Number(body.amount) * 100);
  if (body.visibility === 'public' && (typeof body.fullName !== 'string' || !body.fullName.trim())) return fail(res, 400, 'Full name is required for a public pledge');
  const { data: project, error: projectError } = await supabase.from('projects').select('id, target_amount, school_id, status, schools(first_set_year, last_set_year)').eq('id', body.projectId).maybeSingle();
  if (projectError) return fail(res, 500, 'Could not validate project');
  if (!project || project.status !== 'active') return fail(res, 404, 'Project not found');
  let graduationSetId = body.visibility === 'anonymous' ? (body.graduationSetId || null) : (body.graduationSetId || null);
  if (project.schools.first_set_year != null && project.schools.last_set_year != null && body.visibility === 'public' && !graduationSetId) return fail(res, 400, 'Graduation set is required');
  if (graduationSetId) {
    const { data: set, error } = await supabase.from('graduation_sets').select('id').eq('id', graduationSetId).eq('school_id', project.school_id).maybeSingle();
    if (error || !set) return fail(res, 400, 'Graduation set does not belong to this school');
  }
  const referenceId = `T${randomBytes(7).toString('hex').toUpperCase()}`;
  const { data: inserted, error } = await supabase.rpc('create_pledge_if_available', {
    p_reference: referenceId, p_reply_token: randomUUID(), p_project_id: project.id, p_amount: amount,
    p_visibility: body.visibility, p_full_name: body.visibility === 'public' ? body.fullName.trim() : null,
    p_graduation_set_id: graduationSetId, p_receipt_email: body.receiptEmail.trim(),
    p_dedication: body.dedication?.trim() || null, p_allow_contact: Boolean(body.allowContact), p_is_full_remaining: Boolean(body.isFullRemaining),
  });
  if (error) return fail(res, error.message?.includes('remaining amount') ? 409 : error.code === 'P0002' ? 404 : error.code === '22023' ? 400 : 500, error.message?.includes('remaining amount') ? 'The remaining amount was taken by another pledge' : error.code === 'P0002' ? 'Project not found' : error.code === '22023' ? 'Pledge is below the minimum amount' : 'Could not save pledge');
  const result = Array.isArray(inserted) ? inserted[0] : inserted;
  const receiptData = await receipt(result.reference);
  await sendReceipt(result.id);
  const { visibility, dedication, ...publicReceipt } = receiptData;
  res.status(201).json({ data: { contributionId: result.id, reference: result.reference, receipt: publicReceipt } });
});

router.get('/contributions/:reference/receipt', async (req, res) => {
  const data = await receipt(req.params.reference);
  if (!data) return fail(res, 404, 'Receipt not found');
  const { visibility, ...response } = data;
  res.json({ data: response });
});

router.get('/contributions/:reference/receipt.pdf', async (req, res) => {
  const data = await receipt(req.params.reference);
  if (!data) return fail(res, 404, 'Receipt not found');
  const pdf = await receiptPdf(data);
  res.type('application/pdf').set('Content-Disposition', `attachment; filename="Receipt_${data.reference}.pdf"`).send(pdf);
});

export { receipt as getReceiptData };
export default router;
