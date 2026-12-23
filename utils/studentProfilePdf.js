import PDFDocument from 'pdfkit';
import { finished } from 'node:stream/promises';

const date = value => value ? new Date(value).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '-';
const label = key => key.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase());
const valueText = value => value == null || value === '' ? '-' : value instanceof Date ? date(value) : String(value);

export async function writeStudentProfiles(res, students, loadProfile, filename) {
  const doc = new PDFDocument({ size: 'A4', margin: 42, autoFirstPage: false });
  doc.on('pageAdded', () => {
    doc.save().rect(0, 0, doc.page.width, doc.page.height).fill('#ffffff').restore();
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);
  const completion = finished(res);
  completion.catch(() => {});
  const section = title => {
    if (doc.y > doc.page.height - 110) doc.addPage();
    doc.moveDown(0.7).font('Helvetica-Bold').fontSize(12).fillColor('#176356').text(title).moveDown(0.3);
  };
  const fields = entries => {
    for (const [key, value] of Object.entries(entries || {})) {
      if (['id', '_id', 'profilePhoto', 'createdAt', 'updatedAt', '__v'].includes(key)) continue;
      if (Array.isArray(value)) {
        if (value.length) {
          section(label(key));
          value.forEach(item => typeof item === 'object' && item !== null ? (fields(item.toObject?.() || item), doc.moveDown(0.4)) : doc.text(valueText(item)));
        }
      } else if (value && typeof value === 'object' && !(value instanceof Date)) {
        if (value._bsontype) continue;
        section(label(key)); fields(value.toObject?.() || value);
      } else {
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#344054').text(label(key) + ': ', { continued: true });
        doc.font('Helvetica').fillColor('#202c32').text(valueText(value), { lineGap: 2 });
      }
    }
  };
  try {
    let count = 0;
    for await (const student of students) {
      if (res.destroyed) break;
      const profile = await loadProfile(student);
      doc.addPage(); count++;
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#176356').text('VEDA AGAMA SAMSKRUTHA MAHA PATASHALA');
      doc.moveDown(0.6).fontSize(20).fillColor('#202c32').text('Student Profile');
      doc.fontSize(15).text(profile.student.fullName);
      doc.font('Helvetica').fontSize(10).text('Admission no. ' + profile.student.admissionNo);
      doc.moveDown(0.5).strokeColor('#cbd5d1').lineWidth(0.7).moveTo(42, 183).lineTo(doc.page.width - 42, 183).stroke();
      if (profile.student.profilePhoto) {
        try { doc.image(Buffer.from(profile.student.profilePhoto.split(',')[1], 'base64'), 450, 85, { fit: [95, 95] }); } catch { /* Legacy invalid photo. */ }
      }
      doc.y = Math.max(doc.y + 12, 190);
      for (const [key, item] of Object.entries(profile)) {
        section(label(key));
        if (Array.isArray(item)) {
          if (!item.length) doc.font('Helvetica').fontSize(10).text('No records');
          item.forEach(record => { fields(record.toObject?.() || record); doc.moveDown(0.5); });
        } else fields(item);
      }
    }
    if (!count && !res.destroyed) { doc.addPage(); doc.text('No student records found.'); }
    doc.end();
    await completion;
  } catch (error) { doc.destroy(); throw error; }
}
