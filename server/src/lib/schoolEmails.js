// What a school is emailed after an admin's decision on its registration.
const webAppUrl = () => (process.env.WEB_APP_URL || 'https://tech-teen-tribe-proj.vercel.app').replace(/\/+$/, '');

export function schoolEmail(status, note) {
  const signIn = `${webAppUrl()}/schools/login`;
  const emails = {
    approved: { subject: 'Your school is approved on Alumni Fund', lead: 'Your school has been approved.', noteLabel: 'Note from the reviewer:', end: `Sign in to create your first project:\n${signIn}` },
    changes_requested: { subject: 'Alumni Fund needs a few changes from your school', lead: 'We reviewed your school and need a few changes before we can approve it.', noteLabel: 'What to change:', end: `Sign in and upload the corrected documents. We will then review your school again.\n${signIn}` },
    declined: { subject: 'Your Alumni Fund school registration was declined', lead: 'We reviewed your school and could not approve it.', noteLabel: 'Reason:' },
  };
  const { subject, lead, noteLabel, end } = emails[status];
  return { subject, body: [lead, note && `${noteLabel}\n${note}`, end].filter(Boolean).join('\n\n') };
}
