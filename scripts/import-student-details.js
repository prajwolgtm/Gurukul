import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import Student from '../models/Student.js';

const fields = {
  'admission no': 'admissionNo', 'full name': 'fullName', 'd o b': 'dateOfBirth',
  'blood group': 'bloodGroup', gothra: 'gothra', 'telephone / mobile no': 'guardianPhone',
  'father name': 'fatherName', 'mother name': 'motherName', occupation: 'occupation',
  nationality: 'nationality', religion: 'religion', caste: 'caste', 'mother tongue': 'motherTongue',
  'present address': 'presentAddress', 'permanent address': 'permanentAddress',
  'last school attended': 'lastSchoolAttended', 'last standard studied': 'lastStandardStudied',
  't c details': 'tcDetails', 'admitted to standard': 'admittedToStandard',
  'date of admission': 'dateOfAdmission', 'current standard': 'currentStandard',
  remarks: 'remarks', 'adhar number': 'aadhaarNumber', 'aadhaar number': 'aadhaarNumber',
  'guardian email': 'guardianEmail'
};
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
export const admissionKey = value => {
  const text = clean(value).replace(/\s/g, '').toLowerCase();
  const compact = /^(20\d{2})(\d{3})$/.exec(text);
  if (compact) return `${Number(compact[2])}/${compact[1]}`;
  const slash = /^(\d+)\/(\d{4})$/.exec(text);
  return slash ? `${Number(slash[1])}/${slash[2]}` : text;
};
const nameKey = value => clean(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const dateKey = value => value ? new Date(value).toISOString().slice(0, 10) : '';

export function readStudentRows(source) {
  const workbook = XLSX.readFile(source, { cellDates: false });
  const records = [];
  for (const sheetName of workbook.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '', raw: true });
    const header = rows.findIndex(row => row.some(cell => clean(cell).toLowerCase() === 'admission no'));
    if (header < 0) continue;
    const labels = rows[header].map(value => clean(value).toLowerCase());
    for (let i = header + 1; i < rows.length; i++) {
      const row = rows[i];
      const admission = clean(row[labels.indexOf('admission no')]);
      const fullName = clean(row[labels.indexOf('full name')]);
      if (!admission && !fullName) continue;
      const values = {}, issues = [];
      labels.forEach((label, column) => {
        const field = fields[label];
        const raw = row[column];
        const value = clean(raw);
        if (!field || !value) return;
        if (field === 'dateOfBirth' || field === 'dateOfAdmission') {
          const parsed = typeof raw === 'number' ? XLSX.SSF.parse_date_code(raw) : null;
          if (parsed) values[field] = new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d));
          else if (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))) values[field] = new Date(`${value}T00:00:00Z`);
          else issues.push(`Invalid ${field}`);
        } else if (field === 'bloodGroup') {
          values[field] = value.toUpperCase().replace(/\s/g, '').replace(/([+-])VE$/, '$1');
        } else if (field === 'aadhaarNumber' && !/^\d{12}$/.test(value.replace(/\s/g, ''))) {
          issues.push('Invalid Aadhaar length');
        } else values[field] = value;
      });
      if (/^same(?: as (?:above|present address))?$/i.test(values.permanentAddress || '')) {
        if (values.presentAddress) values.permanentAddress = values.presentAddress;
        else delete values.permanentAddress;
      }
      if (values.presentAddress) values.address = values.presentAddress;
      // The workbook column identifies Veda broadly, not a reliable branch assignment.
      const sourceVeda = clean(row[labels.indexOf('shaakha')]);
      records.push({ sheet: sheetName, row: i + 1, values, sourceVeda, issues });
    }
  }
  const keys = records.map(record => admissionKey(record.values.admissionNo));
  records.forEach((record, index) => {
    if (!record.values.admissionNo || !record.values.fullName) record.issues.push('Missing identity');
    if (keys.filter(key => key === keys[index]).length > 1) record.issues.push('Duplicate admission number in workbook');
  });
  return records;
}

export function planStudentUpdates(records, students) {
  return records.map(record => {
    const key = admissionKey(record.values.admissionNo);
    const candidates = students.filter(student => admissionKey(student.admissionNo) === key);
    if (record.issues.length) return { ...record, action: 'review', reason: record.issues.join('; ') };
    if (candidates.length !== 1) return { ...record, action: 'review', reason: candidates.length ? 'Multiple matching records' : 'No existing admission match; creation needs verified gender and department' };
    const student = candidates[0];
    const sameName = nameKey(student.fullName) === nameKey(record.values.fullName);
    const sameDob = record.values.dateOfBirth && student.dateOfBirth && dateKey(record.values.dateOfBirth) === dateKey(student.dateOfBirth);
    if (!sameName && !sameDob) return { ...record, action: 'review', reason: 'Admission matches but name and birth date do not corroborate identity' };
    const changes = {};
    for (const [field, value] of Object.entries(record.values)) {
      if (field === 'admissionNo') continue;
      const equal = value instanceof Date ? student[field] && dateKey(value) === dateKey(student[field]) : clean(student[field]) === value;
      if (!equal) changes[field] = value;
    }
    return { ...record, action: Object.keys(changes).length ? 'update' : 'unchanged', studentId: student._id, changes, before: student };
  });
}

async function main() {
  const source = process.argv[2];
  if (!source) throw new Error('Usage: node scripts/import-student-details.js /path/students.xlsx [--apply] [--inspect]');
  const records = readStudentRows(source);
  if (!records.length) throw new Error('No student rows found');
  const summary = plans => plans.map(p => ({ sheet: p.sheet, row: p.row, admissionNo: p.values.admissionNo, name: p.values.fullName, action: p.action, reason: p.reason, fields: Object.keys(p.changes || {}), sourceVeda: p.sourceVeda }));
  if (process.argv.includes('--inspect')) {
    console.log(JSON.stringify({ records: records.length, rows: summary(records) }, null, 2));
    return;
  }
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is missing');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 5000, family: 4 });
    const students = await Student.find({}).lean();
    const plans = planStudentUpdates(records, students);
    const updates = plans.filter(plan => plan.action === 'update');
    // Validate only the imported fields, preserving unrelated legacy records.
    for (const plan of updates) await Student.validate(plan.changes, Object.keys(plan.changes));
    if (!process.argv.includes('--apply')) {
      console.log(JSON.stringify({ dryRun: true, records: records.length, updates: updates.length, rows: summary(plans) }, null, 2));
      return;
    }
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'gurukul-student-import-'));
    fs.chmodSync(dir, 0o700);
    const auditPath = path.join(dir, 'audit.json');
    const audit = { source: path.basename(source), sha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'), at: new Date(), database: mongoose.connection.name, plans, applied: [] };
    const save = () => fs.writeFileSync(auditPath, JSON.stringify(audit, null, 2), { mode: 0o600 });
    save();
    for (const plan of updates) {
      const guard = { _id: plan.studentId };
      for (const field of Object.keys(plan.changes)) guard[field] = plan.before[field] === undefined ? { $exists: false } : plan.before[field];
      const result = await Student.updateOne(guard, { $set: plan.changes }, { runValidators: true });
      if (result.matchedCount !== 1) throw new Error(`Concurrent change at worksheet row ${plan.row}. Import stopped; audit: ${auditPath}`);
      audit.applied.push(String(plan.studentId));
      save();
      const after = await Student.findById(plan.studentId).lean();
      for (const [field, value] of Object.entries(plan.changes)) {
        const actual = value instanceof Date ? dateKey(after[field]) : clean(after[field]);
        const expected = value instanceof Date ? dateKey(value) : value;
        if (actual !== expected) throw new Error(`Verification failed at row ${plan.row}, field ${field}; audit: ${auditPath}`);
      }
    }
    console.log(JSON.stringify({ applied: audit.applied.length, unchanged: plans.filter(p => p.action === 'unchanged').length, review: summary(plans.filter(p => p.action === 'review')), auditPath }, null, 2));
  } finally { await mongoose.disconnect(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
}
