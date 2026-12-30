// The "Help and FAQs" and "Terms and privacy" pages: a list of sections, each
// a title (or question) and a body. Everyone can read them; admins edit them.
export const pageSlugs = ['help', 'terms'];
const maxSections = 60;
const titleMax = 150;
const bodyMax = 5000;

export const pageView = (row) => ({ slug: row.slug, sections: row.sections, updatedAt: row.updated_at });

/** Returns { sections } tidied, or { problem } saying what to fix. */
export function readSections(input) {
  if (!Array.isArray(input)) return { problem: 'Sections must be a list' };
  if (input.length > maxSections) return { problem: `A page can have at most ${maxSections} sections` };
  const sections = [];
  for (const [index, item] of input.entries()) {
    const title = typeof item?.title === 'string' ? item.title.trim().replace(/\s+/g, ' ') : '';
    const body = typeof item?.body === 'string' ? item.body.replace(/\r\n?/g, '\n').trim() : '';
    if (!title || !body) return { problem: `Section ${index + 1} needs a title and text` };
    if (title.length > titleMax) return { problem: `The title of section ${index + 1} must be ${titleMax} characters or fewer` };
    if (body.length > bodyMax) return { problem: `The text of section ${index + 1} must be ${bodyMax} characters or fewer` };
    sections.push({ title, body });
  }
  return { sections };
}
