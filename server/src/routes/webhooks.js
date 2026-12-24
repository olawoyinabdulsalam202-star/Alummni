import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../supabase.js';

const router = Router();
function validSignature(req) {
  const secret = process.env.EMAIL_WEBHOOK_SECRET;
  if (!secret) return false;
  const id = req.headers['svix-id']; const timestamp = req.headers['svix-timestamp']; const signature = req.headers['svix-signature'];
  if (!id || !timestamp || !signature || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${req.rawBody?.toString() || ''}`).digest('base64');
  return String(signature).split(' ').some((part) => {
    const value = part.split(',')[1]; if (!value) return false;
    const a = Buffer.from(value); const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

router.post('/webhooks/email-inbound', async (req, res) => {
  if (!validSignature(req)) return res.status(401).json({ error: { message: 'Invalid webhook signature' } });
  const message = req.body?.data || req.body || {};
  const recipients = [...(Array.isArray(message.to) ? message.to : [message.to || '']), ...(Array.isArray(message.recipients) ? message.recipients : [])].join(',');
  const token = /pledge-([a-f0-9-]+)@/i.exec(recipients)?.[1];
  if (!token) return res.status(400).json({ error: { message: 'Pledge reference not found' } });
  const { data: pledge } = await supabase.from('contributions').select('id, visibility').eq('reply_token', token).maybeSingle();
  if (!pledge) return res.status(404).json({ error: { message: 'Pledge not found' } });
  let body = String(message.text || message.html || '').replace(/<[^>]*>/g, ' ').replace(/\n?On .+wrote:[\s\S]*$/i, '').replace(/\n--\s*[\s\S]*$/, '').trim().slice(0, 10000);
  let subject = message.subject || null;
  if (pledge.visibility === 'anonymous') {
    body = 'Anonymous Supporter sent a reply through Alumni Fund.';
    subject = 'Reply from Anonymous Supporter';
  }
  const { error } = await supabase.from('pledge_messages').insert({ contribution_id: pledge.id, sender: 'donor', subject, body, email_message_id: req.headers['svix-id'] || null, delivery_status: 'delivered' });
  if (error) return res.status(500).json({ error: { message: 'Could not save reply' } });
  res.json({ data: { received: true } });
});

router.post('/webhooks/email-events', async (req, res) => {
  if (!validSignature(req)) return res.status(401).json({ error: { message: 'Invalid webhook signature' } });
  const event = req.body?.data || req.body || {}; const id = event.email_id || event.emailId;
  const status = ({ 'email.delivered': 'delivered', 'email.bounced': 'bounced', 'email.opened': 'opened', delivered: 'delivered', bounced: 'bounced', opened: 'opened' })[req.body?.type || event.type];
  if (!id || !status) return res.status(400).json({ error: { message: 'Invalid email event' } });
  const { error } = await supabase.from('email_log').update({ status }).eq('provider_id', id);
  if (error) return res.status(500).json({ error: { message: 'Could not save email event' } });
  await supabase.from('pledge_messages').update({ delivery_status: status }).eq('email_message_id', id);
  res.json({ data: { received: true } });
});

export default router;
