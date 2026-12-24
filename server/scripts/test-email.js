import { Resend } from 'resend';

try {
  const to = process.argv[2];
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new TypeError();
  if (!process.env.EMAIL_API_KEY || !process.env.EMAIL_FROM) throw new Error();
  const resend = new Resend(process.env.EMAIL_API_KEY);
  const { error } = await resend.emails.send({
    from: process.env.EMAIL_FROM,
    to,
    subject: 'Alumni Fund email delivery test',
    text: 'This is a test email from the Alumni Fund backend.',
  });
  if (error) throw error;
  process.stdout.write('success\n');
} catch (error) {
  process.stdout.write(`${error?.constructor?.name || 'Error'}\n`);
  process.exitCode = 1;
}
