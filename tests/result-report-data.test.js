import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import reportRouter from '../routes/exam-reports.routes.js';
import parentRouter from '../routes/parent-dashboard.routes.js';
import marksRouter from '../routes/exam-marks.routes.js';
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

test('publishing releases only ready report cards, with a stable date and parent access scoped to their children', async () => {
  const mongo = await MongoMemoryServer.create();
  let server;
  const previousSecret = process.env.JWT_SECRET;
  try {
    process.env.JWT_SECRET = 'local-result-report-test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const id = () => new mongoose.Types.ObjectId();
    const admin = id(), parent = id(), otherParent = id();
    const student = id(), pending = id(), otherStudent = id(), exam = id(), subject = id();
    await User.collection.insertMany([
      { _id: admin, email: 'admin@example.test', role: 'Admin', isActive: true },
      { _id: parent, email: 'parent@example.test', role: 'Parent', isActive: true },
      { _id: otherParent, email: 'other@example.test', role: 'Parent', isActive: true }
    ]);
    await Student.collection.insertMany([
      { _id: student, fullName: 'Sample Student', linkedStudent: parent },
      { _id: pending, fullName: 'Sample with pending marks', linkedStudent: parent },
      { _id: otherStudent, fullName: 'Different family', linkedStudent: otherParent, guardianEmail: 'parent@example.test' }
    ]);
    await Subject.collection.insertOne({ _id: subject, name: 'Veda' });
    await Exam.collection.insertOne({
      _id: exam, name: 'Half Yearly', academicYear: '2025-2026',
      subjects: [{ subject, maxMarks: 100, passingMarks: 40 }]
    });
    await ExamMarks.collection.insertMany([student, pending, otherStudent].map(studentId => ({
      exam,
      student: studentId,
      status: 'submitted',
      subjectMarks: studentId === pending ? [] : [{ subject, marksObtained: 80, maxMarks: 100, passingMarks: 40 }]
    })));

    const app = express().use('/parent', parentRouter).use('/reports', reportRouter).use('/marks', marksRouter);
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const call = (path, role = 'Parent', method = 'GET') => fetch('http://127.0.0.1:' + server.address().port + path, {
      method,
      headers: { Authorization: 'Bearer ' + jwt.sign({
        id: String(role === 'Admin' ? admin : parent),
        role,
        email: role === 'Admin' ? 'admin@example.test' : 'parent@example.test'
      }, process.env.JWT_SECRET) }
    });
    const pdf = studentId => '/parent/results/' + exam + '/' + studentId + '/pdf';
    const publish = '/reports/exam/' + exam + '/publish';
    assert.equal((await (await call('/parent/exam-marks')).json()).data.length, 0);
    assert.equal((await call(pdf(student))).status, 404);
    assert.equal((await call(publish, 'Parent', 'PUT')).status, 403);
    assert.equal((await call('/marks/exam/' + exam)).status, 403);
    assert.equal((await (await call(publish, 'Admin', 'PUT')).json()).publishedCount, 2);
    const { data } = await (await call('/parent/exam-marks')).json();
    assert.deepEqual(data.map(result => result.studentId), [String(student)]);
    assert.ok(data[0].publishedAt);
    assert.equal('subjectMarks' in data[0], false);
    assert.equal((await call(pdf(otherStudent))).status, 404);
    assert.equal((await call(pdf(pending))).status, 404);
    const response = await call(pdf(student));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/pdf/);
    assert.match(response.headers.get('content-disposition'), /^inline/);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    assert.equal((await (await call(publish, 'Admin', 'PUT')).json()).publishedCount, 0);
    assert.equal((await ExamMarks.findOne({ student })).publishedAt.toISOString(), data[0].publishedAt);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
