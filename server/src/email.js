import { supabase } from './supabase.js';
import { sendEmail } from './lib/mailer.js';

export const emailConfigured = Boolean(process.env.BREVO_API_KEY && process.env.EMAIL_FROM);

export async function sendReceipt(contributionId) {
  const { data: row, error } = await supabase.from('contributions').select('*, projects(title, schools(name, contact_email)), graduation_sets(label)').eq('id', contributionId).maybeSingle();
  if (error || !row) return false;
  const anonymous = row.visibility === 'anonymous';
  const schoolName = row.projects.schools.name;
  const amount = (Number(row.amount) / 100).toLocaleString('en-NG');
  const schoolText = anonymous
    ? `Anonymous Supporter pledged NGN ${amount}.`
    : `${row.full_name}${row.graduation_sets?.label ? `, ${row.graduation_sets.label}` : ''} pledged NGN ${amount}.`;
  const schoolHtml = `<p>${schoolText}</p><p>Project: ${row.projects.title}</p><p>School: ${schoolName}</p><p>Reference: ${row.reference}</p>`;
  const schoolResult = await sendEmail({ to: row.projects.schools.contact_email, subject: `Pledge receipt ${row.reference}`, text: `${schoolText}\nProject: ${row.projects.title}\nSchool: ${schoolName}\nReference: ${row.reference}`, html: schoolHtml });
  const status = schoolResult.sent ? 'sent' : 'failed';
  await supabase.from('email_log').insert({ contribution_id: row.id, to_address: row.projects.schools.contact_email, template: 'receipt_school', provider_id: schoolResult.id, status, sent_at: schoolResult.sent ? new Date().toISOString() : null });
  await supabase.from('pledge_messages').insert({ contribution_id: row.id, sender: 'system', subject: `Pledge receipt ${row.reference}`, body: schoolText, email_message_id: schoolResult.id, delivery_status: status });
  if (!schoolResult.sent) return false;
  await supabase.from('contributions').update({ receipt_sent_at: new Date().toISOString() }).eq('id', row.id);
  const donorCopy = anonymous ? 'Your name was not shared with the school. The school will contact you through Alumni Fund.' : 'The school will contact you through Alumni Fund.';
  const donorResult = await sendEmail({ to: row.receipt_email, subject: `Your Alumni Fund receipt ${row.reference}`, text: `${donorCopy}\nReference: ${row.reference}\nAmount: NGN ${amount}\nProject: ${row.projects.title}\nSchool: ${schoolName}`, html: `<p>${donorCopy}</p><p>Reference: ${row.reference}</p><p>Amount: NGN ${amount}</p><p>Project: ${row.projects.title}</p><p>School: ${schoolName}</p>` });
  await supabase.from('email_log').insert({ contribution_id: row.id, to_address: row.receipt_email, template: 'receipt_donor', provider_id: donorResult.id, status: donorResult.sent ? 'sent' : 'failed', sent_at: donorResult.sent ? new Date().toISOString() : null });
  return donorResult.sent;
}

export async function sendSchoolMessage({ to, subject, body, contributionId, replyToken }) {
  const replyTo = process.env.EMAIL_REPLY_DOMAIN && replyToken ? `pledge-${replyToken}@${process.env.EMAIL_REPLY_DOMAIN}` : undefined;
  const result = await sendEmail({ to, subject, text: body, html: `<p>${body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '<br>')}</p>`, replyTo });
  if (contributionId) await supabase.from('email_log').insert({ contribution_id: contributionId, to_address: to, template: 'school_message', provider_id: result.id, status: result.sent ? 'sent' : 'failed', sent_at: result.sent ? new Date().toISOString() : null });
  return { sent: result.sent, id: result.id };
}
