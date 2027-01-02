import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import reportRouter from '../routes/exam-reports.routes.js';
import parentRouter from '../routes/parent-dashboard.routes.js';
import marksRouter from '../routes/exam-marks.routes.js';
import profileRouter from '../routes/student-profile.routes.js';
import Teacher from '../models/Teacher.js';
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

test('whole-exam viewers can read all students and pending subjects without gaining marks or profile edit access', async () => {
  const mongo = await MongoMemoryServer.create();
  const previousSecret = process.env.JWT_SECRET;
  let server;
  try {
    process.env.JWT_SECRET = 'local-exam-view-test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const id = () => new mongoose.Types.ObjectId();
    const viewer = id(), assignedTeacher = id(), parent = id(), exam = id(), subject = id(), otherSubject = id();
    const partiallyMarked = id(), marked = id(), untouched = id(), absent = id(), outsideExam = id();
    await User.collection.insertMany([
      { _id: viewer, email: 'viewer@example.test', role: 'Teacher', isActive: true },
      { _id: assignedTeacher, email: 'assigned@example.test', role: 'Teacher', isActive: true },
      { _id: parent, email: 'parent@example.test', role: 'Parent', isActive: true }
    ]);
    await Teacher.collection.insertOne({ user: assignedTeacher, studentAudience: { assignedStudents: [marked] } });
    await Student.collection.insertMany([partiallyMarked, marked, untouched, absent, outsideExam].map((student, index) => ({
      _id: student, fullName: 'Sample ' + (index + 1), admissionNo: String(index + 1),
      status: 'active', isActive: true, ...(student === marked && { linkedStudent: parent })
    })));
    await Subject.collection.insertMany([{ _id: subject, name: 'Veda' }, { _id: otherSubject, name: 'Sanskrit' }]);
    await Exam.collection.insertOne({
      _id: exam, status: 'ongoing', name: 'Half Yearly', academicYear: '2027-2028', selectionType: 'custom',
      remarks: 'Check the oral marks before publishing.',
      customStudents: [partiallyMarked, marked, untouched, absent], invigilators: [viewer],
      subjects: [subject, otherSubject].map(id => ({ subject: id, maxMarks: 100, passingMarks: 40 }))
    });
    const mark = (subject, marksObtained) => ({ subject, marksObtained, maxMarks: 100, passingMarks: 40 });
    await ExamMarks.collection.insertMany([
      { exam, student: partiallyMarked, subjectMarks: [mark(subject, 82)] },
      { exam, student: marked, status: 'published', subjectMarks: [mark(subject, 0), mark(otherSubject, 71)] },
      { exam, student: absent, isPresent: false, subjectMarks: [] }
    ]);
    const app = express().use(express.json()).use('/profiles', profileRouter).use('/reports', reportRouter).use('/marks', marksRouter);
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const call = (actor, path, method = 'GET', body) => fetch('http://127.0.0.1:' + server.address().port + path, {
      method, headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + jwt.sign({
          id: String(actor), role: actor === parent ? 'Parent' : 'Teacher'
        }, process.env.JWT_SECRET)
      },
      body: body && JSON.stringify(body)
    });
    const path = '/reports/exam/' + exam + '?format=detailed';
    const response = await call(viewer, path);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.wholeExamView, true);
    assert.equal(data.canDownloadExamPdfs, false);
    assert.equal(data.exam.remarks, 'Check the oral marks before publishing.');
    assert.deepEqual(data.results.map(row => row.student.id), [partiallyMarked, marked, untouched, absent].map(String));
    assert.deepEqual([
      data.statistics.totalStudents, data.statistics.marksEntered,
      data.statistics.marksPending, data.statistics.marksAbsent
    ], [4, 3, 3, 2]);
    assert.equal(data.results[0].marks.subjectMarks[0].marksObtained, 82);
    assert.equal(data.results[1].marks.subjectMarks[0].marksObtained, 0);
    assert.equal(data.results[2].attendance, 'unmarked');
    assert.equal((await call(assignedTeacher, path)).status, 403);
    assert.equal((await call(parent, path)).status, 403);
    assert.equal((await call(viewer, '/profiles/' + marked)).status, 403);
    assert.equal((await call(viewer, '/marks/subject-bulk', 'POST', {
      examId: exam, subjectId: subject, marksRows: [{ student: partiallyMarked, marksObtained: 50 }]
    })).status, 403);

    const profile = await call(assignedTeacher, '/profiles/' + marked);
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).data.exams.recent[0].examRemarks, data.exam.remarks);
    assert.equal((await call(assignedTeacher, '/profiles/' + partiallyMarked)).status, 403);
    const parentProfile = await call(parent, '/profiles/' + marked);
    assert.equal(parentProfile.status, 200);
    assert.equal((await parentProfile.json()).data.exams.recent[0].examRemarks, undefined);
    const studentReport = await call(assignedTeacher, '/reports/student/' + marked);
    assert.equal(studentReport.status, 200);
    assert.equal((await studentReport.json()).data.examResults[0].examRemarks, data.exam.remarks);

    await ExamMarks.collection.updateOne({ exam, student: marked }, { $set: {
      status: 'draft', subjectMarks: [{ ...mark(subject, 0), teacherRemarks: 'Oral score entered.' }]
    } });
    const ongoingPath = '/reports/student/' + marked;
    const ongoing = await call(assignedTeacher, ongoingPath);
    assert.equal(ongoing.status, 200);
    const [unpublished] = (await ongoing.json()).data.examResults;
    assert.equal(unpublished.isPublished, false);
    assert.equal(unpublished.examRemarks, data.exam.remarks);
    assert.equal(unpublished.marks.obtained, null);
    assert.deepEqual(unpublished.marks.subjectMarks.map(row => [row.name, row.marksObtained, row.status]),
      [['Veda', 0, 'Fail'], ['Sanskrit', null, 'Pending']]);
    assert.equal(unpublished.marks.subjectMarks[0].teacherRemarks, 'Oral score entered.');
    const ongoingProfile = (await (await call(assignedTeacher, '/profiles/' + marked)).json()).data.exams.recent[0];
    assert.equal(ongoingProfile.isPublished, false);
    assert.equal(ongoingProfile.examRemarks, data.exam.remarks);
    assert.deepEqual(ongoingProfile.subjectMarks, unpublished.marks.subjectMarks);
    assert.deepEqual((await (await call(assignedTeacher, ongoingPath + '?includeUnpublished=false')).json()).data.examResults, []);
    assert.equal((await call(viewer, ongoingPath + '?includeUnpublished=true')).status, 403);
    assert.equal((await call(parent, ongoingPath + '?includeUnpublished=true')).status, 403);
    assert.deepEqual((await (await call(parent, '/profiles/' + marked)).json()).data.exams.recent, []);
    assert.equal((await call(assignedTeacher, '/reports/pdf/student/' + marked)).status, 404);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
