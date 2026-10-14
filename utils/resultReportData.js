import ExamMarks from '../models/ExamMarks.js';
import ExamResult from '../models/ExamResult.js';
import { buildResultReport, referenceId } from './resultReport.js';

export async function loadReportEntries(query, publishedOnly = false) {
  const populate = [
    { path: 'student', select: 'fullName admissionNo rollNo currentStandard admittedToStandard shaakha department subDepartments batches', populate: [{ path: 'department', select: 'name' }, { path: 'subDepartments', select: 'name' }, { path: 'batches', select: 'name' }] },
    { path: 'subjectMarks.subject', select: 'name code' },
    { path: 'exam', populate: { path: 'subjects.subject', select: 'name code' } }
  ];
  const [marks, results] = await Promise.all([
    ExamMarks.find(query).populate(populate).lean(),
    ExamResult.find({ ...query, isDeleted: { $ne: true } }).populate(populate).lean()
  ]);
  const entries = new Map();
  // Published results take precedence; otherwise use the current marking record.
  for (const entry of [...results.filter(r => !r.isPublished), ...marks, ...results.filter(r => r.isPublished)]) {
    if (!entry.student || !entry.exam) continue;
    if (publishedOnly && !entry.isPublished && entry.status !== 'published' && !entry.exam.resultsPublished) continue;
    entries.set(`${referenceId(entry.exam)}:${referenceId(entry.student)}`, entry);
  }
  return [...entries.values()].sort((a, b) => String(a.student.admissionNo || '').localeCompare(String(b.student.admissionNo || ''), 'en', { numeric: true }));
}

export function examReportResponse(exam, entries, detailed) {
  const calculated = entries.map(entry => ({ entry, report: buildResultReport(exam, entry) }));
  const complete = calculated.filter(item => item.report.complete);
  const passed = calculated.filter(item => item.report.status === 'Pass').length;
  const absent = calculated.filter(item => item.report.status === 'Absent').length;
  const failed = calculated.filter(item => item.report.status === 'Fail').length;
  return {
    exam: { ...exam.toObject(), examName: exam.name || exam.examName, examId: exam._id },
    statistics: {
      totalStudents: entries.length, studentsPresent: entries.length - absent, studentsAbsent: absent,
      studentsPassed: passed, studentsFailed: failed, studentsPending: calculated.filter(item => !item.report.complete).length,
      passPercentage: entries.length ? Number((passed / entries.length * 100).toFixed(2)) : 0,
      averagePercentage: complete.length ? Number((complete.reduce((sum, item) => sum + item.report.percentage, 0) / complete.length).toFixed(2)) : 0,
      highestMarks: complete.length ? Math.max(...complete.map(item => item.report.total)) : 0,
      lowestMarks: complete.length ? Math.min(...complete.map(item => item.report.total)) : 0,
      gradeDistribution: {}
    },
    groups: [],
    ...(detailed ? { results: calculated.map(({ entry, report }) => ({
      resultId: entry._id,
      student: { id: entry.student._id, _id: entry.student._id, name: entry.student.fullName, studentId: entry.student.admissionNo, rollNumber: entry.student.rollNo || '', batches: entry.student.batches || [] },
      attendance: report.status === 'Absent' ? 'absent' : 'present',
      marks: {
        obtained: report.complete ? report.total : null, total: report.maximum, percentage: report.percentage,
        components: report.rows.map(row => ({ name: row.name, maxMarks: row.maximum, obtainedMarks: row.obtained })),
        subjectMarks: report.rows.map(row => ({ subject: row.id, subjectName: row.name, name: row.name, marksObtained: row.obtained, obtainedMarks: row.obtained, maxMarks: row.maximum, status: row.status }))
      },
      result: { grade: report.grade, status: report.status.toLowerCase(), isPass: report.status === 'Pass', isPublished: report.published }
    })) } : {})
  };
}
