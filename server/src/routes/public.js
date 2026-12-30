import { Router } from 'express';
import { supabase } from '../supabase.js';
import { budgetLine, daysLeft, money } from '../lib/projects.js';
import { pageSlugs, pageView } from '../lib/pages.js';

const router = Router();
const fail = (res, status, message) => res.status(status).json({ error: { message } });
const plain = (value = '') => value.replace(/<[^>]*>/g, '').replace(/!?(\[([^\]]*)\])\([^)]*\)/g, '$2').replace(/[*_`>#~-]/g, '').replace(/\s+/g, ' ').trim();
const visible = (row) => row.visibility === 'anonymous' ? 'Anonymous Supporter' : row.full_name;
const publicPath = (bucket, path) => supabase.storage.from(bucket).getPublicUrl(path).data.publicUrl;

async function projectCards(rows) {
  return Promise.all(rows.map(async (project) => {
    const [{ data: totals }, { data: media }] = await Promise.all([
      supabase.from('project_totals').select('total_received, donor_count').eq('project_id', project.id).maybeSingle(),
      supabase.from('project_media').select('storage_path').eq('project_id', project.id).order('sort_order').limit(1),
    ]);
    const totalRaised = money(totals?.total_received);
    return {
      id: project.id, slug: project.slug, title: project.title, schoolName: project.schools?.name,
      location: [project.schools?.city, project.schools?.address].filter(Boolean).join(', '),
      coverImageUrl: media?.[0] ? publicPath('project-media', media[0].storage_path) : null,
      daysLeft: daysLeft(project.target_completion_date),
      percentFunded: project.target_amount ? Math.round(totalRaised / money(project.target_amount) * 100) : 0,
      headline: project.headline || project.title,
      pitch: plain(project.pitch).split(/(?<=[.!?])\s/)[0] || '', categoryId: project.category_id,
      categoryName: project.categories?.name, priority: project.priority,
      isSchoolVerified: Boolean(project.schools?.verified_at), totalRaised,
      targetAmount: money(project.target_amount),
    };
  }));
}

router.get('/stats', async (req, res) => {
  const [{ data: totals, error: totalsError }, { count: schools, error: schoolsError }, { count: projects, error: projectsError }] = await Promise.all([
    supabase.from('contributions').select('amount').eq('status', 'received'),
    supabase.from('schools').select('*', { count: 'exact', head: true }).eq('status', 'approved'),
    supabase.from('projects').select('*', { count: 'exact', head: true }).in('status', ['active', 'completed']),
  ]);
  if (totalsError || schoolsError || projectsError) return fail(res, 500, 'Could not load platform stats');
  res.json({ data: { totalRaised: money(totals.reduce((sum, row) => sum + Number(row.amount), 0)), schoolsHelped: schools || 0, projectCount: projects || 0 } });
});

// "Help and FAQs" and "Terms and privacy"; admins save them with PUT /admin/pages/:slug.
router.get('/pages/:slug', async (req, res) => {
  if (!pageSlugs.includes(req.params.slug)) return fail(res, 404, 'Page not found');
  const { data, error } = await supabase.from('site_pages').select('slug,sections,updated_at').eq('slug', req.params.slug).maybeSingle();
  if (error || !data) return fail(res, 500, 'Could not load page');
  res.json({ data: pageView(data) });
});

router.get('/categories', async (req, res) => {
  const { data, error } = await supabase.from('categories').select('id, name').order('name');
  if (error) return fail(res, 500, 'Could not load categories');
  res.json({ data });
});

router.get('/projects/urgent', async (req, res) => {
  const limit = Math.min(24, Math.max(1, Number.parseInt(req.query.limit, 10) || 6));
  const { data, error } = await supabase.from('projects').select('*, schools(name, city, address, verified_at), categories(name)')
    .eq('status', 'active').order('target_completion_date', { ascending: true, nullsFirst: false }).limit(limit);
  if (error) return fail(res, 500, 'Could not load projects');
  res.json({ data: await projectCards(data) });
});

router.get('/projects', async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const rawSize = req.query.pageSize === undefined ? 12 : Number(req.query.pageSize);
  if (!Number.isInteger(rawSize) || rawSize < 1 || rawSize > 24) return fail(res, 400, 'pageSize must be an integer from 1 to 24');
  const { data, error } = await supabase.from('projects').select('*, schools(name, city, address, verified_at), categories(name)')
    .eq('status', 'active');
  if (error) return fail(res, 500, 'Could not load projects');
  let cards = await projectCards(data);
  const search = String(req.query.search || '').trim().toLowerCase();
  const location = String(req.query.location || '').trim().toLowerCase();
  const category = String(req.query.category || '').trim().toLowerCase();
  cards = cards.filter((item) => (!search || `${item.title} ${item.headline} ${item.pitch} ${item.schoolName}`.toLowerCase().includes(search))
    && (!location || item.location?.toLowerCase().includes(location)) && (!category || item.categoryName?.toLowerCase() === category));
  const sort = ['most_funded', 'least_funded'].includes(req.query.sort) ? req.query.sort : 'most_urgent';
  cards.sort((a, b) => sort === 'most_funded' ? b.percentFunded - a.percentFunded : sort === 'least_funded' ? a.percentFunded - b.percentFunded : (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));
  res.json({ data: { items: cards.slice((page - 1) * rawSize, page * rawSize), total: cards.length, page } });
});

router.get('/contributions/recent', async (req, res) => {
  const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
  const { data, error } = await supabase.from('contributions').select('amount, full_name, visibility, dedication, projects(title, school_id, schools(name))')
    .eq('status', 'received').order('created_at', { ascending: false }).limit(limit);
  if (error) return fail(res, 500, 'Could not load recent contributions');
  res.json({ data: data.map((row) => ({ displayName: visible(row), schoolName: row.projects?.schools?.name, amount: money(row.amount), ...(row.visibility === 'public' && row.dedication ? { dedication: row.dedication } : {}) })) });
});

async function projectDetail(req, res, bySlug) {
  const column = bySlug ? 'slug' : 'id';
  const { data: project, error } = await supabase.from('projects').select('*, schools(id, name, city, address, verified_at, pupil_count, kind, first_set_year, last_set_year), categories(name)')
    .eq(column, bySlug ? req.params.slug : req.params.projectId).maybeSingle();
  if (error) return fail(res, 500, 'Could not load project');
  if (!project || !['active', 'completed'].includes(project.status)) return fail(res, 404, 'Project not found');
  const [{ data: media, error: mediaError }, { data: totals, error: totalsError }] = await Promise.all([
    supabase.from('project_media').select('id, storage_path, type').eq('project_id', project.id).order('sort_order'),
    supabase.from('project_totals').select('total_received, total_pledged, donor_count').eq('project_id', project.id).maybeSingle(),
  ]);
  if (mediaError || totalsError) return fail(res, 500, 'Could not load project');
  const school = project.schools;
  const graduationSets = [];
  if (school.first_set_year && school.last_set_year) {
    const { data: sets, error: setsError } = await supabase.from('graduation_sets').select('id, year, label').eq('school_id', school.id).gte('year', school.first_set_year).lte('year', school.last_set_year).order('year', { ascending: false });
    if (setsError) return fail(res, 500, 'Could not load graduation sets');
    graduationSets.push(...sets.map(({ id, label }) => ({ id, label })));
  }
  const totalRaised = money(totals?.total_received);
  const { data: budget, error: budgetError } = await supabase.from('budget_items').select('item, quantity, unit_cost').eq('project_id', project.id);
  if (budgetError) return fail(res, 500, 'Could not load budget');
  let budgetDocument = null;
  if (project.budget_document_path) {
    const { data: document, error: documentError } = await supabase.storage.from('school-documents').createSignedUrl(project.budget_document_path, 300);
    if (documentError) return fail(res, 500, 'Could not load budget document');
    budgetDocument = { url: document.signedUrl, sizeBytes: project.budget_document_size };
  }
  res.json({ data: {
    id: project.id, slug: project.slug, title: project.title, headline: project.headline || project.title,
    school: { id: school.id, name: school.name, isVerified: Boolean(school.verified_at), pupilCount: school.pupil_count, kind: school.kind, graduationSets },
    schoolName: school.name, location: [school.city, school.address].filter(Boolean).join(', '),
    story: project.pitch, pitch: project.pitch, pitchFormat: 'markdown',
    media: media.map((item) => ({ id: item.id, url: publicPath('project-media', item.storage_path), type: item.type })),
    targetAmount: money(project.target_amount), totalRaised, amountRemaining: Math.max(0, money(project.target_amount) - totalRaised - money(totals?.total_pledged)), donorCount: Number(totals?.donor_count || 0),
    endDate: project.target_completion_date, daysLeft: daysLeft(project.target_completion_date), status: project.status,
    categoryId: project.category_id, categoryName: project.categories?.name, priority: project.priority,
    storyTitle: project.story_title, tagline: project.tagline, impact: project.impact,
    launchedAt: project.published_at, budgetReviewedAt: project.budget_reviewed_at,
    budgetDocument,
    budgetItems: budget.map(budgetLine),
  } });
}
router.get('/projects/slug/:slug', (req, res) => projectDetail(req, res, true));
router.get('/projects/:projectId', (req, res) => projectDetail(req, res, false));

router.get('/projects/:projectId/budget-items', async (req, res) => {
  const { data, error } = await supabase.from('budget_items').select('item, quantity, unit_cost').eq('project_id', req.params.projectId);
  if (error) return fail(res, 500, 'Could not load budget items');
  res.json({ data: data.map(budgetLine) });
});

router.get('/projects/:projectId/updates', async (req, res) => {
  const { data: project, error: projectError } = await supabase.from('projects').select('title, school_id, schools(contact_name, contact_role)').eq('id', req.params.projectId).maybeSingle();
  if (projectError) return fail(res, 500, 'Could not load updates');
  if (!project) return fail(res, 404, 'Project not found');
  const { data, error } = await supabase.from('project_updates').select('id, note, quick_status, published_at, author_id, project_update_media(id, storage_path, type), profiles(full_name, role)').eq('project_id', req.params.projectId).order('published_at', { ascending: false });
  if (error) return fail(res, 500, 'Could not load updates');
  res.json({ data: data.map((row) => ({ id: row.id, title: project.title, note: row.note, status: row.quick_status, publishedAt: row.published_at, media: (row.project_update_media || []).map((item) => ({ id: item.id, url: publicPath('project-media', item.storage_path), type: item.type })), ...((row.profiles?.full_name || project.schools.contact_name) ? { authorName: row.profiles?.full_name || project.schools.contact_name } : {}), ...(project.schools.contact_role ? { authorRole: project.schools.contact_role } : {}) })) });
});

router.get('/projects/:projectId/supporters', async (req, res) => {
  const { data, error } = await supabase.from('contributions').select('full_name, visibility, amount, created_at, graduation_sets(label)').eq('project_id', req.params.projectId).eq('status', 'received').order('created_at', { ascending: false });
  if (error) return fail(res, 500, 'Could not load supporters');
  res.json({ data: data.map((row) => ({ displayName: visible(row), affiliation: row.visibility === 'public' ? row.graduation_sets?.label || null : null, amount: money(row.amount), createdAt: row.created_at })) });
});

router.get('/projects/:projectId/contribution-summary', async (req, res) => {
  const { data: project, error } = await supabase.from('projects').select('id, title, target_amount, school_id, schools(id, name, verified_at)').eq('id', req.params.projectId).maybeSingle();
  if (error) return fail(res, 500, 'Could not load contribution summary');
  if (!project) return fail(res, 404, 'Project not found');
  const { data: total, error: totalError } = await supabase.from('project_totals').select('total_received, total_pledged').eq('project_id', project.id).maybeSingle();
  if (totalError) return fail(res, 500, 'Could not load contribution summary');
  const targetAmount = money(project.target_amount); const totalRaised = money(total?.total_received);
  // Money already pledged can't be pledged again (create_pledge_if_available).
  const amountRemaining = Math.max(0, targetAmount - totalRaised - money(total?.total_pledged));
  res.json({ data: { title: project.title, schoolName: project.schools.name, isSchoolVerified: Boolean(project.schools.verified_at), percentFunded: targetAmount ? Math.round(totalRaised / targetAmount * 100) : 0, amountRemaining, minimumAmount: Math.min(500, amountRemaining) } });
});

router.post('/projects/:projectId/shares', async (req, res) => {
  const allowed = ['whatsapp', 'instagram', 'facebook', 'x', 'copy_link'];
  if (!allowed.includes(req.body?.channel)) return fail(res, 400, 'Invalid share channel');
  const { error } = await supabase.from('project_shares').insert({ project_id: req.params.projectId, channel: req.body.channel });
  if (error) return fail(res, error.code === '23503' ? 404 : 500, error.code === '23503' ? 'Project not found' : 'Could not save share');
  res.json({ data: { ok: true } });
});

export default router;
