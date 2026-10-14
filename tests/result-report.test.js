import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildResultReport, buildReportExamQuery } from '../utils/resultReport.js';

const exam = { subjects: ['veda', 'sanskrit', 'stotra'].map(id => ({ subject: { _id: id, name: id }, maxMarks: 100, passingMarks: 40, includeInResultTotal: id !== 'stotra' })) };
const entry = { subjectMarks: [46, 23, 34].map((marksObtained, i) => ({ subject: exam.subjects[i].subject, maxMarks: 100, passingMarks: 40, marksObtained })) };

test('totals use every included subject and exclude configured additional subjects', () => {
  const report = buildResultReport(exam, entry);
  assert.equal(report.rows.length, 3);
  assert.equal(report.total, 69);
  assert.equal(report.maximum, 200);
  assert.equal(report.percentage, 34.5);
  assert.equal(report.status, 'Fail');
});
test('zero, missing, absent and incomplete divisions remain distinct', () => {
  const zero = buildResultReport(exam, { subjectMarks: entry.subjectMarks.map(row => ({ ...row, marksObtained: 0 })) });
  assert.equal(zero.percentage, 0);
  assert.equal(zero.status, 'Fail');
  assert.equal(buildResultReport(exam, { subjectMarks: [entry.subjectMarks[0]] }).percentage, null);
  const absent = buildResultReport(exam, { ...entry, isPresent: false });
  assert.equal(absent.status, 'Absent');
  assert.equal(absent.total, 0);
  const missing = { ...entry, subjectMarks: [{ ...entry.subjectMarks[0], useDivisions: true, divisionMarks: [] }] };
  assert.equal(buildResultReport(exam, missing).rows[0].status, 'Pending');
});
test('divisions override stale saved totals and zero passing threshold is valid', () => {
  const configured = { subjects: [{ subject: 'veda', maxMarks: 20, passingMarks: 0, useDivisions: true, divisions: [{ name: 'One' }, { name: 'Two' }] }] };
  const report = buildResultReport(configured, { subjectMarks: [{ subject: 'veda', maxMarks: 20, passingMarks: 0, marksObtained: 99, useDivisions: true, divisionMarks: [{ divisionName: 'One', marksObtained: 0 }, { divisionName: 'Two', marksObtained: 8 }] }] });
  assert.equal(report.total, 8);
  assert.equal(report.percentage, 40);
  assert.equal(report.status, 'Pass');
});
test('oral/written are only populated when explicitly classified; internal remarks stay private', () => {
  assert.equal(buildResultReport(exam, entry).rows[0].oral, null);
  const markedExam = { subjects: exam.subjects.map(row => ({ ...row, reportMarkType: 'oral' })) };
  assert.equal(buildResultReport(markedExam, entry).rows[0].oral, 46);
  assert.equal(buildResultReport(exam, { subjectMarks: [{ ...entry.subjectMarks[0], internalRemarks: 'Private', remarks: 'Private legacy field', teacherRemarks: 'Keep practising' }] }).rows[0].remarks, 'Keep practising');
});
test('year, term and selected exam combine using AND, with no fallback to other exams', () => {
  const query = buildReportExamQuery({ academicYear: '2025-2026', term: '1', examId: '0123456789abcdef01234567' });
  assert.equal(query.$and.length, 3);
  assert.deepEqual(query.$and[2], { _id: '0123456789abcdef01234567' });
});
