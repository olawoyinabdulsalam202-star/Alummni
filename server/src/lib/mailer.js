let warnedDisabled = false;

export function assertMailerConfig(env = process.env) {
  if (env.NODE_ENV === 'production' && (!env.BREVO_API_KEY || !env.EMAIL_FROM)) {
    throw new Error('BREVO_API_KEY and EMAIL_FROM are required in production');
  }
}

assertMailerConfig();

function disabledWarning() {
  if (warnedDisabled) return;
  warnedDisabled = true;
  console.warn('Email is disabled because BREVO_API_KEY is not configured');
}

function providerCode(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : 'UNKNOWN';
}

function logFailure(status, code) {
  if (status === 429) console.error('email provider rate limit reached');
  else console.error(`Email delivery failed: HTTP ${status} ${code}`);
}

export async function sendEmail({ to, subject, html, text, replyTo }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    disabledWarning();
    return { sent: false, id: null, status: null, code: 'EMAIL_DISABLED' };
  }

  const body = {
    sender: { name: process.env.EMAIL_FROM_NAME || '', email: process.env.EMAIL_FROM || '' },
    to: [{ email: to }],
    subject,
    ...(html ? { htmlContent: html } : {}),
    ...(text ? { textContent: text } : {})
  };
  if (replyTo) body.replyTo = { email: replyTo };

  let lastStatus = 0;
  let lastCode = 'NETWORK_ERROR';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) {
        let result = {};
        try { result = await response.json(); } catch {}
        return { sent: true, id: result.messageId || null, status: response.status, code: null };
      }
      lastStatus = response.status;
      let payload = {};
      try { payload = await response.json(); } catch {}
      lastCode = providerCode(payload.code);
      if (response.status < 500 || attempt === 1) break;
    } catch {
      lastStatus = 0;
      lastCode = 'NETWORK_ERROR';
      if (attempt === 1) break;
    }
  }
  logFailure(lastStatus, lastCode);
  return { sent: false, id: null, status: lastStatus, code: lastCode };
}
