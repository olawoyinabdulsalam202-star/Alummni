import { Resend } from 'resend';
import { supabase } from './supabase.js';
import { receiptPdf } from './receipts.js';

const client = process.env.EMAIL_API_KEY ? new Resend(process.env.EMAIL_API_KEY) : null;
export const emailConfigured = Boolean(client);

export async function sendReceipt(contributionId) {
  const { data: row, error } = await supabase.from('contributions').select('*, projects(title, schools(name, contact_email)), graduation_sets(label)').eq('id', contributionId).maybeSingle();
  if (error || !row) return false;
  const makeReceipt = (schoolCopy) => ({ reference: row.reference, amount: Number(row.amount) / 100, visibleAs: row.visibility === 'anonymous' ? 'Anonymous Supporter' : row.full_name, projectTitle: row.projects.title, schoolName: row.projects.schools.name, status: row.status, createdAt: row.created_at, visibility: row.visibility, dedication: schoolCopy && row.visibility === 'anonymous' ? null : row.dedication, classSet: row.visibility === 'public' ? row.graduation_sets?.label : null, giverEmail: row.visibility === 'public' ? row.receipt_email : null });
  if (!client) {
    await supabase.from('pledge_messages').insert({ contribution_id: row.id, sender: 'system', subject: 'Pledge receipt', body: 'Email delivery is not configured.', delivery_status: 'failed' });
    await supabase.from('email_log').insert({ contribution_id: row.id, to_address: row.projects.schools.contact_email, template: 'receipt_school', status: 'failed' });
    return false;
  }
  const attachment = (await receiptPdf(makeReceipt(true), { schoolCopy: true })).toString('base64');
  const schoolText = row.visibility === 'anonymous'
    ? `Anonymous Supporter pledged NGN ${(Number(row.amount) / 100).toLocaleString('en-NG')}.${row.dedication ? ` Dedication: ${row.dedication}` : ''}`
    : `${row.full_name}${row.graduation_sets?.label ? ` · ${row.graduation_sets.label}` : ''} pledged NGN ${(Number(row.amount) / 100).toLocaleString('en-NG')}.`;
  const { data: sent, error: mailError } = await client.emails.send({ from: process.env.EMAIL_FROM, to: row.projects.schools.contact_email, subject: `Pledge receipt ${row.reference}`, text: schoolText, attachments: [{ filename: `Receipt_${row.reference}.pdf`, content: attachment }] });
  const status = mailError ? 'failed' : 'sent';
  await supabase.from('email_log').insert({ contribution_id: row.id, to_address: row.projects.schools.contact_email, template: 'receipt_school', provider_id: sent?.id || null, status, sent_at: mailError ? null : new Date().toISOString() });
  await supabase.from('pledge_messages').insert({ contribution_id: row.id, sender: 'system', subject: `Pledge receipt ${row.reference}`, body: schoolText, email_message_id: sent?.id || null, delivery_status: status });
  if (mailError) return false;
  await supabase.from('contributions').update({ receipt_sent_at: new Date().toISOString() }).eq('id', row.id);
  const donorPdf = (await receiptPdf(makeReceipt(false))).toString('base64');
  const donorCopy = row.visibility === 'anonymous' ? 'Your name was not shared with the school. The school will contact you through Alumni Fund.' : 'The school will contact you through Alumni Fund.';
  const { data: donorSent, error: donorError } = await client.emails.send({ from: process.env.EMAIL_FROM, to: row.receipt_email, subject: `Your Alumni Fund receipt ${row.reference}`, text: donorCopy, attachments: [{ filename: `Receipt_${row.reference}.pdf`, content: donorPdf }] });
  await supabase.from('email_log').insert({ contribution_id: row.id, to_address: row.receipt_email, template: 'receipt_donor', provider_id: donorSent?.id || null, status: donorError ? 'failed' : 'sent', sent_at: donorError ? null : new Date().toISOString() });
  return !donorError;
}

export async function sendSchoolMessage({ to, subject, body, contributionId, replyToken }) {
  if (!client) return { sent: false, id: null };
  const replyTo = process.env.EMAIL_REPLY_DOMAIN && replyToken ? `pledge-${replyToken}@${process.env.EMAIL_REPLY_DOMAIN}` : undefined;
  const { data, error } = await client.emails.send({ from: process.env.EMAIL_FROM, to, subject, text: body, replyTo });
  if (contributionId) await supabase.from('email_log').insert({ contribution_id: contributionId, to_address: to, template: 'school_message', provider_id: data?.id || null, status: error ? 'failed' : 'sent', sent_at: error ? null : new Date().toISOString() });
  return { sent: !error, id: data?.id || null };
}
