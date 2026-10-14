import fs from 'node:fs/promises';
import path from 'node:path';
import { generateStudentMarksheet, generateSubjectMarksheet, generateCompleteExamReport } from '../utils/resultPdf.js';

const folder = path.resolve(process.argv[2] || '../../output/pdf');
await fs.mkdir(folder, { recursive: true });
const subjects = ['Veda', 'Samskruta', 'Jyoutisha (Astrology)', 'Stotra'].map((name, i) => ({ subject: { _id: `subject-${i}`, name }, maxMarks: 100, passingMarks: 40, includeInResultTotal: i < 2, reportMarkType: 'oral' }));
const exam = { name: 'Halfyearly Examination - Sample', academicYear: '2025-2026', examDate: '2026-01-15', subjects };
const student = { fullName: 'Sample Student', admissionNo: '08/2025', rollNo: 'SYVM82', department: { name: 'Shuklayajur Veda' }, subDepartments: [{ name: 'Madhyandina Shakha' }], currentStandard: 'Moola 1st Year' };
const entry = { exam, student, status: 'draft', subjectMarks: subjects.map((subject, i) => ({ ...subject, marksObtained: [46, 23, 28, 34][i], teacherRemarks: i === 1 ? 'Regular revision and reading practice are recommended.' : '' })) };
await generateStudentMarksheet(student, {}, [entry], path.join(folder, 'sample-student-result.pdf'));
const wideExam = { ...exam, name: 'Annual Examination - Layout Test', subjects: Array.from({ length: 12 }, (_, i) => ({ ...subjects[0], subject: { _id: `wide-${i}`, name: `Subject ${i + 1} with a longer descriptive title` } })) };
const entries = Array.from({ length: 38 }, (_, i) => ({ student: { ...student, fullName: `Sample Student ${i + 1} With A Longer Name`, admissionNo: `${i + 1}/2025` }, subjectMarks: wideExam.subjects.map(s => ({ ...s, marksObtained: 80 })), isPresent: i !== 2 }));
await generateCompleteExamReport(wideExam, entries, path.join(folder, 'qa-wide-result-register.pdf'));
await generateSubjectMarksheet(wideExam, wideExam.subjects[0].subject, entries, path.join(folder, 'qa-subject-register.pdf'));
await generateStudentMarksheet(student, {}, [{ ...entries[0], exam: wideExam }], path.join(folder, 'qa-long-result-card.pdf'));
console.log('Generated sample card and pagination QA PDFs in', folder);
