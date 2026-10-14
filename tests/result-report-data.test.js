import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Exam from '../models/Exam.js';
import Student from '../models/Student.js';
import Subject from '../models/Subject.js';
import '../models/Department.js';
import '../models/SubDepartment.js';
import '../models/Batch.js';
import ExamMarks from '../models/ExamMarks.js';
import ExamResult from '../models/ExamResult.js';
import { loadReportEntries, examReportResponse } from '../utils/resultReportData.js';
import { buildReportExamQuery } from '../utils/resultReport.js';

test('reports scope exams, merge published results and marks, and hide drafts from families', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri());
    const id = () => new mongoose.Types.ObjectId();
    const student = id(), otherStudent = id(), subject = id(), exam = id(), otherExam = id();
    await Student.collection.insertMany([{ _id: student, fullName: 'Sample A', admissionNo: '1/2025' }, { _id: otherStudent, fullName: 'Sample B', admissionNo: '2/2025' }]);
    await Subject.collection.insertOne({ _id: subject, name: 'Veda' });
    const settings = { name: 'Quarterly', academicYear: '2025-2026', semester: '1', subjects: [{ subject, maxMarks: 100, passingMarks: 40 }] };
    await Exam.collection.insertMany([{ ...settings, _id: exam, examId: 'REPORT-TEST-1' }, { ...settings, _id: otherExam, examId: 'REPORT-TEST-2', semester: '2' }]);
    const mark = score => [{ subject, marksObtained: score, maxMarks: 100, passingMarks: 40 }];
    await ExamMarks.collection.insertMany([
      { exam, student, status: 'draft', subjectMarks: mark(90) },
      { exam, student: otherStudent, status: 'draft', subjectMarks: mark(20) },
      { exam: otherExam, student, status: 'draft', subjectMarks: mark(5) }
    ]);
    await ExamResult.collection.insertOne({ exam, student, isPublished: true, subjectMarks: mark(80), attendance: 'present' });
    const matched = await Exam.find(buildReportExamQuery({ academicYear: '2025-2026', term: '1' }));
    assert.equal(matched.length, 1);
    const staffEntries = await loadReportEntries({ exam });
    assert.equal(staffEntries.length, 2);
    assert.equal(staffEntries[0].subjectMarks[0].marksObtained, 80);
    const parentEntries = await loadReportEntries({ exam, student }, true);
    assert.equal(parentEntries.length, 1);
    assert.equal((await loadReportEntries({ exam, student: otherStudent }, true)).length, 0);
    const response = examReportResponse(matched[0], staffEntries, true);
    assert.equal(response.statistics.studentsPassed, 1);
    assert.equal(response.results[0].marks.percentage, 80);
    assert.equal(response.results[1].marks.obtained, 20);
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
});
