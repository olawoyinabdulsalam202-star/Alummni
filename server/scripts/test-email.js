try {
  const to = process.argv[2];
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new TypeError();
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = () => {};
  console.error = () => {};
  const { sendEmail } = await import('../src/lib/mailer.js');
  const result = await sendEmail({ to, subject: 'Alumni Fund email delivery test', text: 'This is a test email from the Alumni Fund backend.', html: '<p>This is a test email from the Alumni Fund backend.</p>' });
  console.warn = originalWarn;
  console.error = originalError;
  if (result.sent) process.stdout.write('success\n');
  else process.stdout.write(`HTTP ${result.status ?? 0} ${result.code ?? 'EMAIL_DISABLED'}\n`);
} catch (error) {
  process.stdout.write('HTTP 0 EMAIL_SEND_FAILED\n');
  process.exitCode = 1;
}
