import PDFDocument from 'pdfkit';

const labels = {
  title: 'Alumni Fund', subtitle: 'Contribution pledge receipt', amount: 'PLEDGE AMOUNT', status: 'PLEDGED',
  reference: 'REFERENCE', date: 'DATE', giver: 'SUPPORTER', project: 'PROJECT', school: 'SCHOOL',
  panelTitle: 'What happens next', giverMessage: 'The school will contact you through Alumni Fund.', anonymousMessage: 'Your name was not shared with the school.',
  footer: 'Alumni Fund · Supporting schools through their alumni',
};

export function receiptPdf(receipt, { schoolCopy = false } = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  const chunks = [];
  const done = new Promise((resolve, reject) => { doc.on('data', (chunk) => chunks.push(chunk)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  const width = 595; const blue = '#1a73b8'; const gray = '#667085';
  doc.rect(0, 0, width, 129).fill(blue);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(22).text(labels.title, 56, 35);
  doc.fillColor('#d5e6f2').font('Helvetica').fontSize(9).text(labels.subtitle, 56, 76);
  doc.fillColor(gray).font('Helvetica-Bold').fontSize(7.5).text(labels.amount, 56, 170);
  doc.fillColor('#0f1b2d').fontSize(28).text(`NGN ${Number(receipt.amount).toLocaleString('en-NG')}`, 56, 191);
  doc.roundedRect(469, 194, 70, 20, 10).fill('#e8f5e9').fillColor('#2e7d3a').fontSize(8).text(String(receipt.status || 'pledged').toUpperCase(), 469, 200, { width: 70, align: 'center' });
  doc.moveTo(56, 258).lineTo(539, 258).strokeColor('#d5e6f2').stroke();
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(receipt.createdAt));
  const rows = [[labels.reference, receipt.reference], [labels.date, date], [labels.giver, receipt.visibleAs], ...(schoolCopy && receipt.visibility === 'public' ? [['CLASS SET', receipt.classSet || ''], ['EMAIL', receipt.giverEmail || '']] : schoolCopy && receipt.dedication ? [['DEDICATION', receipt.dedication]] : []), [labels.project, receipt.projectTitle], [labels.school, receipt.schoolName]];
  let y = 282;
  for (const [label, value] of rows) {
    doc.fillColor(gray).font('Helvetica-Bold').fontSize(7.5).text(label, 56, y);
    doc.fillColor('#101828').font('Helvetica').fontSize(10).text(String(value || ''), 199, y - 2, { width: 340 });
    y += 36;
    doc.moveTo(56, y - 12).lineTo(539, y - 12).strokeColor('#d5e6f2').stroke();
  }
  doc.roundedRect(56, Math.max(478, y + 14), 483, 64, 6).fill('#eaf4fb');
  doc.rect(56, Math.max(478, y + 14), 3, 64).fill(blue);
  const py = Math.max(478, y + 14);
  doc.fillColor(blue).font('Helvetica-Bold').fontSize(10).text(labels.panelTitle, 72, py + 13);
  doc.fillColor('#344054').font('Helvetica').fontSize(9).text(schoolCopy ? 'This receipt is for the school’s records.' : labels.giverMessage, 72, py + 32);
  if (!schoolCopy && receipt.visibility === 'anonymous') doc.text(labels.anonymousMessage, 72, py + 44);
  doc.moveTo(56, 760).lineTo(539, 760).strokeColor('#d5e6f2').stroke();
  doc.fillColor(gray).fontSize(7.5).text(labels.footer, 56, 778);
  doc.end();
  return done;
}
