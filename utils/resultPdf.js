import PDFDocument from 'pdfkit';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildResultReport, referenceId, resultPublicationDate } from './resultReport.js';

const logo = fileURLToPath(new URL('../assets/gurukul-official-logo.png', import.meta.url));
const ink = '#202c32';
const accent = '#176356';
const muted = '#59656c';
const format = value => value === null || value === undefined ? '-' : Number(value).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const name = student => student.fullName || student.personalInfo?.fullName || student.name || 'Not recorded';
const date = value => value && !Number.isNaN(new Date(value).getTime()) ? new Date(value).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : 'Not recorded';

function text(doc, value, x, y, width, size = 10, bold = false, align = 'left', color = ink) {
  doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
  doc.text(String(value ?? '-'), x, y, { width, align, lineGap: 2 });
}

function header(doc, title, exam, continuation = false) {
  const w = doc.page.width - 80;
  doc.rect(24, 24, doc.page.width - 48, doc.page.height - 48).lineWidth(0.6).stroke('#c9d4d0');
  const landscape = doc.page.width > doc.page.height;
  const logoSize = landscape ? 24 : 42;
  if (fs.existsSync(logo)) doc.image(logo, (doc.page.width - logoSize) / 2, 33, { fit: [logoSize, logoSize] });
  const headingY = (landscape ? 37 : 41) + logoSize;
  text(doc, 'VEDA AGAMA SAMSKRUTHA MAHA PATASHALA', 40, headingY, w, landscape ? 12 : 14, true, 'center');
  text(doc, 'VED VIGNAN MAHA VIDYA PEETH | VEDA DEPARTMENT', 40, doc.y + (landscape ? 2 : 4), w, 8.5, true, 'center', muted);
  text(doc, 'Sri Sri Gurukul, Udayapura, Bengaluru - 560082', 40, doc.y + 3, w, 8.5, false, 'center', muted);
  const ruleY = doc.y + (landscape ? 6 : 9);
  doc.moveTo(40, ruleY).lineTo(doc.page.width - 40, ruleY).lineWidth(1).stroke(accent);
  text(doc, title, 40, ruleY + (landscape ? 6 : 10), w, landscape ? 13 : 17, true, 'center', accent);
  text(doc, `${exam.name || exam.examName || 'Examination'}${continuation ? ' - continued' : ''}`, 40, doc.y + 3, w, 11, true, 'center');
  text(doc, `Academic year: ${exam.academicYear || exam.academicInfo?.academicYear || 'Not recorded'}   |   Exam date: ${date(exam.examDate)}`, 40, doc.y + 4, w, 9, false, 'center', muted);
  return doc.y + (landscape ? 7 : 16);
}

function footer(doc) {
  const range = doc.bufferedPageRange();
  for (let page = range.start; page < range.start + range.count; page++) {
    doc.switchToPage(page);
    const y = doc.page.height - 55;
    doc.moveTo(40, y - 9).lineTo(doc.page.width - 40, y - 9).lineWidth(0.5).stroke('#c9d4d0');
    text(doc, 'Issued by Veda Department Examination Authority', 40, y, doc.page.width - 160, 8, false, 'left', muted);
    text(doc, `${page + 1} / ${range.count}`, doc.page.width - 110, y, 70, 8, false, 'right', muted);
  }
}

async function writePdf(outputPath, landscape, render) {
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 40, bufferPages: true, info: { Title: 'Gurukul Examination Results', Author: 'Veda Department' } });
  const stream = fs.createWriteStream(outputPath);
  const finished = new Promise((resolve, reject) => { stream.on('finish', resolve); stream.on('error', reject); doc.on('error', reject); });
  doc.pipe(stream);
  try { render(doc); footer(doc); doc.end(); } catch (error) { doc.destroy(); stream.destroy(); throw error; }
  await finished;
  return outputPath;
}

function table(doc, columns, rows, startY, nextPage, bottom = doc.page.height - 86) {
  let y = startY;
  const compact = doc.page.width > doc.page.height;
  const padding = compact ? 6 : 8;
  const minHeight = compact ? 26 : 30;
  const rowHeight = values => Math.max(minHeight, ...values.map((value, i) =>
    doc.heightOfString(String(value ?? '-'), { width: columns[i].width - 14, lineGap: 2 }) + padding * 2));
  const row = (values, isHeader = false) => {
    doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    const height = rowHeight(values);
    let x = 40;
    values.forEach((value, i) => {
      const failed = !isHeader && value === 'Fail';
      doc.rect(x, y, columns[i].width, height).fillAndStroke(isHeader ? '#e9f1ee' : failed ? '#fee2e2' : '#ffffff', '#cbd5d1');
      text(doc, value, x + 7, y + padding, columns[i].width - 14, 9, isHeader || failed, columns[i].align || 'left', failed ? '#991b1b' : ink);
      x += columns[i].width;
    });
    y += height;
  };
  row(columns.map(col => col.title), true);
  for (const values of rows) {
    doc.font('Helvetica').fontSize(9);
    const height = rowHeight(values);
    if (y + height > bottom) { doc.addPage(); y = nextPage(); row(columns.map(col => col.title), true); }
    row(values);
  }
  return y;
}

function studentCard(doc, student, exam, entry) {
  const report = buildResultReport(exam, entry);
  const w = doc.page.width - 80;
  const continuation = () => {
    const y = header(doc, 'PROGRESS REPORT', exam, true);
    text(doc, `${name(student)}  |  Admission no. ${student.admissionNo || student.studentId || '-'}`, 40, y, w, 10, true);
    return doc.y + 15;
  };
  let y = header(doc, 'PROGRESS REPORT', exam);
  const fields = [
    ['STUDENT NAME', name(student)], ['ADMISSION NUMBER', student.admissionNo || student.studentId || '-'],
    ['VEDA / DEPARTMENT', student.department?.name || '-'], ['SHAKHA', student.subDepartments?.map(s => s.name).filter(Boolean).join(', ') || student.shaakha || '-'],
    ['STANDARD / CLASS', student.currentStandard || student.admittedToStandard || '-'], ['ROLL NUMBER', student.rollNo || '-']
  ];
  for (let i = 0; i < fields.length; i += 2) {
    let bottom = y;
    for (let j = 0; j < 2; j++) {
      const x = 40 + j * (w / 2 + 4);
      text(doc, fields[i + j][0], x, y, w / 2 - 14, 8, true, 'left', muted);
      text(doc, fields[i + j][1], x, y + 14, w / 2 - 14, 11, true);
      bottom = Math.max(bottom, doc.y);
    }
    y = bottom + 14;
  }
  text(doc, report.published ? 'PUBLISHED RESULT' : 'PROVISIONAL RESULT - NOT PUBLISHED', 40, y, w, 8, true, 'left', muted);
  if (report.published) text(doc, `Generated on: ${date(resultPublicationDate(exam, entry))}`, 40, doc.y + 3, w, 8, false, 'left', muted);
  y = doc.y + 14;
  const columns = [{ title: 'No.', width: 30 }, { title: 'Subject', width: w - 283 }, { title: 'Oral', width: 45, align: 'center' }, { title: 'Written', width: 49, align: 'center' }, { title: 'Total / Max.', width: 76, align: 'center' }, { title: 'Result', width: 83, align: 'center' }];
  y = table(doc, columns, report.rows.map((r, i) => [i + 1, `${r.name}${r.included ? '' : ' *'}`, format(r.oral), format(r.written), `${r.status === 'Absent' ? 'AB' : format(r.obtained)} / ${format(r.maximum)}`, r.status]), y, continuation);
  if (y + 190 > doc.page.height - 86) { doc.addPage(); y = continuation(); }
  y += 16;
  text(doc, 'TOTAL MARKS', 40, y, w / 3, 8, true, 'left', muted);
  text(doc, 'PERCENTAGE', 40 + w / 3, y, w / 3, 8, true, 'left', muted);
  text(doc, 'OVERALL RESULT', 40 + w * 2 / 3, y, w / 3, 8, true, 'left', muted);
  text(doc, report.complete ? `${format(report.total)} / ${format(report.maximum)}` : 'Pending', 40, y + 16, w / 3, 16, true);
  text(doc, report.percentage === null ? '-' : `${report.percentage.toFixed(2)}%`, 40 + w / 3, y + 16, w / 3, 16, true);
  if (report.status === 'Fail') doc.rect(40 + w * 2 / 3 - 4, y + 12, w / 3, 27).fill('#fee2e2');
  text(doc, report.status, 40 + w * 2 / 3, y + 16, w / 3, 16, true, 'left', report.status === 'Fail' ? '#991b1b' : ink);
  y += 48;
  text(doc, '- = no separate component recorded. AB = absent. Pending = incomplete marks.', 40, y, w, 8, false, 'left', muted);
  y = doc.y + 8;
  if (report.rows.some(r => !r.included)) { text(doc, '* Additional subject: excluded from overall total, percentage and result.', 40, y, w, 8, false, 'left', muted); y = doc.y + 8; }
  for (const row of report.rows.filter(r => r.remarks)) {
    doc.fontSize(9);
    if (y + doc.heightOfString(`${row.name}: ${row.remarks}`, { width: w }) > doc.page.height - 160) { doc.addPage(); y = continuation(); }
    text(doc, `${row.name}: ${row.remarks}`, 40, y, w, 9); y = doc.y + 8;
  }
  if (y + 90 > doc.page.height - 86) { doc.addPage(); y = continuation(); }
  y = Math.max(y + 60, doc.page.height - 145);
  signatures(doc, y);
}

function signatures(doc, y) {
  [40, doc.page.width - 220].forEach(x => doc.moveTo(x, y).lineTo(x + 180, y).lineWidth(0.7).stroke(muted));
  text(doc, 'Academic In-charge', 40, y + 9, 180, 10, true, 'center');
  text(doc, 'Principal', doc.page.width - 220, y + 9, 180, 10, true, 'center');
}

function signedRegister(doc, columns, rows, heading) {
  const firstPage = doc.bufferedPageRange().count - 1;
  table(doc, columns, rows, heading(), heading, doc.page.height - 114);
  const lastPage = doc.bufferedPageRange().count - 1;
  for (let page = firstPage; page <= lastPage; page++) {
    doc.switchToPage(page);
    signatures(doc, doc.page.height - 96);
  }
}

export const generateStudentMarksheet = (student, examData, entries, outputPath) => writePdf(outputPath, false, doc => {
  entries.forEach((entry, index) => { if (index) doc.addPage(); studentCard(doc, student, entry.exam || examData, entry); });
});

export const generateExamResultCards = (exam, entries, outputPath) => writePdf(outputPath, false, doc => {
  entries.forEach((entry, index) => { if (index) doc.addPage(); studentCard(doc, entry.student || {}, exam, entry); });
});

export const generateSubjectMarksheet = (exam, subject, entries, outputPath) => writePdf(outputPath, false, doc => {
  const heading = () => { const y = header(doc, 'SUBJECT MARKS REGISTER', exam); text(doc, subject.name, 40, y, doc.page.width - 80, 12, true); return doc.y + 15; };
  const w = doc.page.width - 80;
  signedRegister(doc, [{ title: 'No.', width: 30 }, { title: 'Student', width: w - 263 }, { title: 'Admission no.', width: 83 }, { title: 'Marks / Max.', width: 75 }, { title: 'Result', width: 75 }], entries.map((entry, i) => {
    const row = buildResultReport(exam, entry).rows.find(row => row.id === referenceId(subject));
    return [i + 1, name(entry.student || {}), entry.student?.admissionNo || '-', `${row?.status === 'Absent' ? 'AB' : format(row?.obtained)} / ${format(row?.maximum)}`, row?.status || 'Pending'];
  }), heading);
});

export const generateCompleteExamReport = (exam, entries, outputPath) => writePdf(outputPath, true, doc => {
  const reports = entries.map(entry => ({ entry, report: buildResultReport(exam, entry) }));
  const subjects = [...new Map(reports.flatMap(({ report }) => report.rows.map(row => [row.id, row]))).values()];
  const w = doc.page.width - 80;
  // Split wide registers into subject bands; repeat student identity on each band.
  for (let offset = 0; offset < Math.max(subjects.length, 1); offset += 5) {
    if (offset) doc.addPage();
    const band = subjects.slice(offset, offset + 5);
    const heading = () => {
      const y = header(doc, 'EXAMINATION RESULT REGISTER', exam);
      text(doc, `Subjects ${offset + 1}-${offset + band.length} of ${subjects.length} | AB = absent; - = pending; * = excluded from total`, 40, y, w, 9);
      text(doc, reports.every(({ report }) => report.published) ? 'PUBLISHED RESULTS' : 'CONTAINS PROVISIONAL / UNPUBLISHED RESULTS', 40, doc.y + 6, w, 8, true, 'left', muted);
      return doc.y + 14;
    };
    const columns = [{ title: 'Student', width: 135 }, { title: 'Admission', width: 77 }, ...band.map(s => ({ title: `${s.name}${s.included ? '' : ' *'}`, width: (w - 377) / Math.max(band.length, 1), align: 'center' })), { title: 'Total', width: 65 }, { title: '%', width: 45 }, { title: 'Result', width: 55 }];
    signedRegister(doc, columns, reports.map(({ entry, report }) => [name(entry.student || {}), entry.student?.admissionNo || '-', ...band.map(s => {
      const row = report.rows.find(r => r.id === s.id);
      return row?.status === 'Absent' ? 'AB' : row?.obtained === null || !row ? '-' : `${format(row.obtained)}/${format(row.maximum)}`;
    }), report.complete ? `${format(report.total)}/${format(report.maximum)}` : '-', report.percentage?.toFixed(2) ?? '-', report.status]), heading);
  }
});
