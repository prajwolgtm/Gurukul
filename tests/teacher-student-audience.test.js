import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import reportRouter from '../routes/exam-reports.routes.js';
import dashboardRouter from '../routes/dashboard.routes.js';
import attendanceRouter from '../routes/attendance.routes.js';
import requestsRouter from '../routes/requests.routes.js';
import studentsRouter from '../routes/students.routes.js';
import Exam from '../models/Exam.js';
import ExamResult from '../models/ExamResult.js';
import ClassAttendance from '../models/ClassAttendance.js';
import SubjectClass from '../models/SubjectClass.js';
import Subject from '../models/Subject.js';
import SubDepartment from '../models/SubDepartment.js';
import classesRouter from '../routes/classes.routes.js';
import classAttendanceRouter from '../routes/class-attendance.routes.js';
import subjectsRouter from '../routes/subjects.routes.js';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import DailyAttendance from '../models/DailyAttendance.js';
import { getAcademicYearFromDate } from '../utils/academicYear.js';
import profileRouter from '../routes/student-profile.routes.js';
import teacherRouter from '../routes/teacher-management.routes.js';
import marksRouter from '../routes/exam-marks.routes.js';
import examRouter from '../routes/exam-management.routes.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';

test('a teacher profile saves the same active roster as the exam custom audience preview', async () => {
  const mongo = await MongoMemoryReplSet.create();
  let server;
  try {
    process.env.JWT_SECRET = 'local-teacher-audience-test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const id = () => new mongoose.Types.ObjectId();
    const admin = id(), teacherUser = id(), otherTeacher = id(), parent = id(), department = id(), shakha = id();
    const office = id(), hod = id(), coordinator = id(), principal = id();
    const teacher = id(), secondTeacherProfile = id(), fromRule = id(), manuallyAdded = id(), leftOut = id(), outside = id();
    await User.collection.insertMany([
      { _id: admin, role: 'Admin', email: 'admin@example.test' },
      { _id: teacherUser, role: 'Teacher', fullName: 'Sample Teacher', email: 'old@example.test' },
      { _id: otherTeacher, role: 'Teacher', email: 'other@example.test' },
      { _id: parent, role: 'Parent', email: 'family@example.test' },
      { _id: office, role: 'Office Staff', email: 'office@example.test' },
      { _id: hod, role: 'HOD', email: 'hod@example.test' },
      { _id: coordinator, role: 'Coordinator', email: 'coordinator@example.test' },
      { _id: principal, role: 'Principal', email: 'principal@example.test' }
    ]);
    await User.collection.createIndex({ email: 1 }, { unique: true });
    await Teacher.collection.insertMany([
      { _id: teacher, user: teacherUser, employeeId: 'SAMPLE-1' },
      { _id: secondTeacherProfile, user: otherTeacher, employeeId: 'SAMPLE-2' }
    ]);
    await Student.collection.insertMany([
      { _id: fromRule, fullName: 'Sample A', admissionNo: 'SAMPLE-A', dateOfBirth: new Date('2014-01-01'),
        gender: 'Male', fatherName: 'Sample Guardian', guardianPhone: '1234567890',
        department, subDepartments: [shakha], status: 'active', isActive: true },
      { _id: manuallyAdded, fullName: 'Sample B', status: 'active', isActive: true },
      { _id: leftOut, fullName: 'Sample C', department, subDepartments: [shakha], status: 'leftout', isActive: false },
      { _id: outside, fullName: 'Unassigned Student', status: 'active', isActive: true }
    ]);
    const app = express().use(express.json()).use('/teachers', teacherRouter).use('/exams', examRouter).use('/profiles', profileRouter)
      .use('/marks', marksRouter).use('/reports', reportRouter).use('/dashboard', dashboardRouter).use('/attendance', attendanceRouter)
      .use('/students', studentsRouter).use('/requests', requestsRouter)
      .use('/classes', classesRouter).use('/class-attendance', classAttendanceRouter).use('/subjects', subjectsRouter);
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const call = (actor, role, path, method = 'GET', body) => fetch('http://127.0.0.1:' + server.address().port + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + jwt.sign({ id: String(actor), role, fullName: 'Sample Staff' }, process.env.JWT_SECRET)
      },
      body: body && JSON.stringify(body)
    });
    const teacherProfile = '/teachers/' + teacher;
    assert.equal((await call(parent, 'Parent', teacherProfile, 'PUT', { email: 'blocked@example.test' })).status, 403);
    assert.equal((await call(admin, 'Admin', teacherProfile, 'PUT', { email: 'invalid' })).status, 400);
    const duplicate = await call(admin, 'Admin', teacherProfile, 'PUT', { email: ' OTHER@example.test ', qualification: 'Should not save' });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).field, 'email');
    assert.equal((await Teacher.findById(teacher)).qualification, undefined);
    const invalidProfile = await call(admin, 'Admin', teacherProfile, 'PUT', { email: 'unsaved@example.test', experience: -3 });
    assert.equal(invalidProfile.status, 400);
    assert.equal((await User.findById(teacherUser)).email, 'old@example.test');
    const changed = await call(admin, 'Admin', teacherProfile, 'PUT', { email: ' New+Staff@example.education ', qualification: 'Sample qualification' });
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).teacher.user.email, 'new+staff@example.education');
    assert.equal((await User.findOne({ email: 'new+staff@example.education' }))._id.toString(), String(teacherUser));
    assert.equal(await User.exists({ email: 'old@example.test' }), null);
    assert.equal((await Teacher.findById(teacher)).qualification, 'Sample qualification');

    const endpoint = '/teachers/' + teacher + '/student-audience';
    const audience = {
      audienceCriteria: [
        { selectionType: 'department', targetDepartment: String(department) },
        { selectionType: 'subDepartment', targetDepartment: String(department), targetSubDepartments: [String(shakha)] }
      ],
      customStudents: [String(fromRule), String(manuallyAdded), String(leftOut)]
    };
    assert.equal((await call(parent, 'Parent', endpoint)).status, 403);
    assert.equal((await call(otherTeacher, 'Teacher', endpoint)).status, 404);
    assert.equal((await call(teacherUser, 'Teacher', endpoint, 'PUT', audience)).status, 403);
    assert.equal((await call(admin, 'Admin', endpoint, 'PUT', {
      ...audience, audienceCriteria: [{ selectionType: 'batch', targetDepartment: String(department) }]
    })).status, 400);
    const preview = await (await call(admin, 'Admin', '/exams/preview-students', 'POST', { selectionType: 'custom', ...audience })).json();
    const saved = await call(admin, 'Admin', endpoint, 'PUT', audience);
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json()).students.map(student => student._id), preview.students.map(student => student._id));
    const restored = await (await call(teacherUser, 'Teacher', endpoint)).json();
    assert.deepEqual(restored.students.map(student => student._id), [String(fromRule), String(manuallyAdded)]);
    assert.deepEqual(restored.customStudents, [String(fromRule), String(manuallyAdded)]);
    assert.equal(restored.audienceCriteria.length, 2);
    const profilePath = '/profiles/' + fromRule;
    const studentProfile = await call(admin, 'Admin', profilePath);
    assert.equal(studentProfile.status, 200);
    assert.deepEqual((await studentProfile.json()).data.assignedTeachers, ['Sample Teacher']);
    assert.equal((await call(parent, 'Parent', profilePath)).status, 403);
    const now = new Date();
    const academicYear = getAcademicYearFromDate(now);
    const ownExam = id(), unrelatedExam = id(), delegatedExam = id(), ownClass = id(), unrelatedClass = id();
    const assignedSubject = id(), otherSubject = id(), batch = id();
    await SubDepartment.collection.insertOne({ _id: shakha, name: 'Shaakal', code: 'SHA', department });
    await Exam.collection.insertMany([
      { _id: ownExam, name: 'Assigned exam', selectionType: 'custom', customStudents: [fromRule, manuallyAdded, outside], academicYear, status: 'completed', invigilators: [teacherUser],
        subjects: [
          { subject: assignedSubject, maxMarks: 100, teacherAccess: [{ teacher: teacherUser, permission: 'edit' }] },
          { subject: otherSubject, maxMarks: 100, teacherAccess: [{ teacher: teacherUser, permission: 'view' }] }
        ] },
      { _id: delegatedExam, name: 'Shakha exam', selectionType: 'subDepartment', targetSubDepartments: [shakha],
        academicYear, examDate: now, status: 'ongoing', subjects: [
          { subject: otherSubject, maxMarks: 100, teacherAccess: [{ teacher: otherTeacher, permission: 'edit' }] },
          { subject: assignedSubject, maxMarks: 100, teacherAccess: [{ teacher: otherTeacher, permission: 'view' }] }
        ] },
      { _id: unrelatedExam, name: 'Unassigned exam', selectionType: 'custom', customStudents: [outside], academicYear, status: 'completed' }
    ]);
    await ExamResult.collection.insertMany([
      { exam: ownExam, student: fromRule, isPublished: true, publishedAt: now },
      { exam: ownExam, student: outside, isPublished: true, publishedAt: now }
    ]);
    await SubjectClass.collection.insertMany([
      { _id: ownClass, classTeacher: admin, additionalTeachers: [{ teacher: teacherUser }], status: 'active', isDeleted: false,
        students: [{ student: fromRule }, { student: outside }], academicInfo: { academicYear } },
      { _id: unrelatedClass, classTeacher: otherTeacher, status: 'active', isDeleted: false,
        students: [{ student: fromRule }], academicInfo: { academicYear } }
    ]);
    await Subject.collection.insertMany([
      { _id: assignedSubject, name: 'Assigned subject', code: 'OWN', teachers: [{ teacher: teacherUser }],
        batches: [batch], classes: [ownClass, unrelatedClass], isActive: true },
      { _id: otherSubject, name: 'Other subject', code: 'OTHER', teachers: [{ teacher: otherTeacher }],
        batches: [batch], classes: [ownClass], isActive: true }
    ]);
    const attendanceSessionId = id();
    const sessionDate = new Date(now);
    sessionDate.setHours(0, 0, 0, 0);
    await ClassAttendance.collection.insertOne({
      _id: attendanceSessionId, subjectClass: ownClass, sessionStatus: 'completed', academicInfo: { academicYear },
      sessionId: 'test-session', sessionDate, sessionStartTime: '09:00', sessionEndTime: '10:00',
      sessionInfo: { duration: 60 }, conductedBy: admin, createdBy: admin, isDeleted: false,
      attendance: [{ student: fromRule, status: 'present', markedBy: admin }, { student: outside, status: 'absent', markedBy: admin }]
    });
    await Promise.all([
      LeaveRequest.collection.insertMany([fromRule, outside].map(student => ({ student, status: 'approved', startDate: now, endDate: now }))),
      VisitRequest.collection.insertMany([fromRule, outside].map(student => ({ student, status: 'pending', preferredDate: now }))),
      DailyAttendance.collection.insertMany([manuallyAdded, outside].map(student => ({
        student, attendanceDate: now, lastSickMarkedAt: now, sessions: { morning_class: { status: 'Absent' } }
      })))
    ]);

    const summary = await (await call(teacherUser, 'Teacher', '/dashboard/summary?academicYear=' + academicYear)).json();
    assert.equal(summary.data.statistics.students.total, 2);
    assert.equal(summary.data.statistics.students.active, 2);
    assert.equal(summary.data.statistics.classes.active, 1);
    assert.equal(summary.data.statistics.attendance.absent, 0);
    assert.equal(summary.data.statistics.requests.leave.total, 1);
    assert.equal(summary.data.statistics.requests.visit.total, 1);
    assert.deepEqual(summary.data.recentActivity.exams.map(exam => exam.name).sort(), ['Assigned exam', 'Shakha exam']);
    assert.deepEqual(summary.data.pendingMarks.map(item => [item.subjectId, item.students.map(student => student._id)]),
      [[String(assignedSubject), [String(manuallyAdded)]]]);
    const saveMark = (student, marksObtained) => call(teacherUser, 'Teacher', '/marks/subject-bulk', 'POST', {
      examId: ownExam, subjectId: assignedSubject, marksRows: [{ student, marksObtained }]
    });
    const zeroMark = await saveMark(manuallyAdded, 0);
    const savedMark = await zeroMark.json();
    assert.equal(zeroMark.status, 200);
    assert.equal(savedMark.results.success[0].subjectMark.marksObtained, 0);
    const corrected = await (await saveMark(manuallyAdded, 14)).json();
    assert.equal(corrected.results.success[0].subjectMark.marksObtained, 14);
    const publishedMark = await (await saveMark(fromRule, 99)).json();
    assert.equal(publishedMark.results.errors[0].error, 'Published marks are locked.');
    const entryOnly = await (await call(teacherUser, 'Teacher', '/marks/exam/' + ownExam + '?entryOnly=true')).json();
    assert.deepEqual(entryOnly.exam.subjects.map(item => item.subject.name), ['Assigned subject']);
    assert.deepEqual(entryOnly.examMarks[0].subjectMarks.map(item => item.subject.name), ['Assigned subject']);
    const fullView = await (await call(teacherUser, 'Teacher', '/marks/exam/' + ownExam)).json();
    assert.deepEqual(fullView.exam.subjects.map(item => item.subject.name), ['Assigned subject', 'Other subject']);

    const updatedDashboard = await (await call(teacherUser, 'Teacher', '/dashboard/summary?academicYear=' + academicYear)).json();
    assert.deepEqual(updatedDashboard.data.pendingMarks, []);


    const teacherGet = async path => (await call(teacherUser, 'Teacher', path)).json();
    const classList = await teacherGet('/classes?myClasses=false&showAllYears=true');
    assert.deepEqual(classList.data.classes.map(item => item._id), [String(ownClass)]);
    assert.deepEqual(classList.data.classes[0].students.map(item => item.student._id), [String(fromRule)]);
    const classDetail = await teacherGet('/classes/' + ownClass);
    assert.equal(classDetail.data.recentSessions[0].statistics.totalStudents, 1);
    assert.equal((await call(teacherUser, 'Teacher', '/classes/' + unrelatedClass)).status, 403);
    assert.equal((await call(teacherUser, 'Teacher', '/classes/' + ownClass, 'PUT', {})).status, 403);
    assert.equal((await call(teacherUser, 'Teacher', '/classes/' + ownClass + '/students', 'POST', {})).status, 403);
    const subjects = await teacherGet('/exams/subjects?includeInactive=true');
    assert.deepEqual(subjects.subjects.map(subject => subject._id), [String(assignedSubject)]);
    assert.deepEqual(subjects.subjects[0].classes.map(item => item._id), [String(ownClass)]);
    assert.deepEqual((await teacherGet('/subjects?teacherId=' + otherTeacher)).subjects.map(item => item._id), [String(assignedSubject)]);
    assert.deepEqual((await teacherGet('/subjects/batch/' + batch)).subjects.map(item => item._id), [String(assignedSubject)]);
    assert.equal((await call(teacherUser, 'Teacher', '/subjects/' + otherSubject)).status, 403);
    assert.equal((await call(teacherUser, 'Teacher', '/exams/subjects', 'POST', { name: 'Denied', code: 'DENIED' })).status, 403);
    const classAttendance = await teacherGet('/class-attendance/class/' + ownClass);
    assert.deepEqual(classAttendance.data.attendance[0].attendance.map(item => item.student._id), [String(fromRule)]);
    const markAttendance = student => call(teacherUser, 'Teacher', '/class-attendance/mark', 'POST', {
      classId: ownClass, date: sessionDate.toISOString(), attendanceType: 'normal', attendanceData: [{ studentId: student, status: 'late' }]
    });
    assert.equal((await markAttendance(outside)).status, 403);
    const marked = await markAttendance(fromRule);
    const markedBody = await marked.json();
    assert.equal(marked.status, 200, JSON.stringify(markedBody));
    assert.deepEqual(markedBody.data.attendance.attendance.map(item => item.student._id), [String(fromRule)]);
    const savedAttendance = await ClassAttendance.findById(attendanceSessionId).lean();
    assert.deepEqual(savedAttendance.attendance.map(item => item.status), ['late', 'absent']);
    assert.equal(String(savedAttendance.attendance[1].markedBy), String(admin));

    assert.deepEqual(summary.data.recentActivity.results.map(result => result.studentName), ['Sample A']);
    const report = await call(teacherUser, 'Teacher', '/reports/pdf/student/' + fromRule);
    assert.equal(report.status, 200);
    assert.match(report.headers.get('content-type'), /application\/pdf/);
    await report.arrayBuffer();
    assert.equal((await call(teacherUser, 'Teacher', '/reports/pdf/student/' + outside)).status, 403);
    const today = await (await call(teacherUser, 'Teacher', '/attendance/today-status')).json();
    assert.deepEqual(today.data.lists.sick.map(student => student.id), [String(manuallyAdded)]);
    assert.deepEqual(today.data.lists.absent.map(student => student.id), [String(manuallyAdded)]);
    assert.equal((await call(otherTeacher, 'Teacher', '/dashboard/summary')).status, 200);
    const emptySummary = await (await call(otherTeacher, 'Teacher', '/dashboard/summary')).json();
    assert.equal(emptySummary.data.statistics.students.total, 0);
    assert.deepEqual(emptySummary.data.recentActivity.exams, []);
    assert.deepEqual(emptySummary.data.pendingMarks.map(entry => [entry.examId, entry.subjectId, entry.students.map(student => student._id)]),
      [[String(delegatedExam), String(otherSubject), [String(fromRule)]]]);
    const delegatedList = await (await call(otherTeacher, 'Teacher', '/exams?showAllYears=true')).json();
    const adminList = await (await call(admin, 'Admin', '/exams?showAllYears=true')).json();
    assert.equal(delegatedList.exams.find(exam => exam._id === String(delegatedExam)).eligibleStudentsCount, 1);
    assert.equal(adminList.exams.find(exam => exam._id === String(delegatedExam)).eligibleStudentsCount, 1);
    const delegatedPath = '/exams/' + delegatedExam;
    const entryRoster = await (await call(otherTeacher, 'Teacher', delegatedPath + '?entryOnly=true')).json();
    assert.deepEqual(entryRoster.eligibleStudents.map(student => student._id), [String(fromRule)]);
    const generalExam = await (await call(otherTeacher, 'Teacher', delegatedPath)).json();
    assert.deepEqual(generalExam.eligibleStudents, []);
    assert.equal((await call(otherTeacher, 'Teacher', profilePath)).status, 403);
    const saveDelegated = (student, subjectId) => call(otherTeacher, 'Teacher', '/marks/subject-bulk', 'POST', {
      examId: delegatedExam, subjectId, marksRows: [{ student, marksObtained: 65 }]
    });
    assert.equal((await saveDelegated(manuallyAdded, otherSubject)).status, 403);
    assert.equal((await saveDelegated(fromRule, assignedSubject)).status, 403);
    const delegatedMark = await (await saveDelegated(fromRule, otherSubject)).json();
    assert.equal(delegatedMark.results.success[0].marksObtained, 65);
    const savedDelegated = await (await call(otherTeacher, 'Teacher', '/marks/exam/' + delegatedExam + '?entryOnly=true')).json();
    assert.equal(savedDelegated.examMarks[0].subjectMarks[0].marksObtained, 65);
    const afterDelegated = await (await call(otherTeacher, 'Teacher', '/dashboard/summary?academicYear=' + academicYear)).json();
    assert.deepEqual(afterDelegated.data.pendingMarks, []);

    const listed = await (await call(teacherUser, 'Teacher', '/students')).json();
    assert.equal(listed.pagination.totalStudents, 2);
    assert.equal((await call(teacherUser, 'Teacher', '/students/' + outside)).status, 403);
    const outsideLeave = await (await call(teacherUser, 'Teacher', '/requests/leave?studentId=' + outside)).json();
    const outsideVisit = await (await call(teacherUser, 'Teacher', '/requests/visit?studentId=' + outside)).json();
    assert.deepEqual(outsideLeave.data, []);
    assert.deepEqual(outsideVisit.data, []);
    assert.equal((await call(teacherUser, 'Teacher', '/students/' + outside + '/health-records')).status, 403);
    assert.equal((await call(teacherUser, 'Teacher', '/students/' + fromRule + '/health-records', 'POST', {})).status, 403);

    const teacherProfileData = await (await call(teacherUser, 'Teacher', profilePath)).json();
    assert.equal(teacherProfileData.data.permissions.canAddNotes, true);
    assert.equal(teacherProfileData.data.permissions.canEditNotes, false);
    assert.equal((await call(teacherUser, 'Teacher', '/profiles/' + outside)).status, 403);
    assert.equal((await call(teacherUser, 'Teacher', '/profiles/' + outside + '/attendance-report')).status, 403);
    assert.equal((await call(teacherUser, 'Teacher', '/profiles/' + outside + '/notes', 'POST', { content: 'Denied' })).status, 403);
    const note = await call(teacherUser, 'Teacher', profilePath + '/notes', 'POST', { content: 'Test progress note' });
    assert.equal(note.status, 201);
    const { note: savedNote } = await note.json();
    assert.equal((await call(teacherUser, 'Teacher', profilePath + '/notes/' + savedNote.id, 'PUT', { content: 'Denied' })).status, 403);
    assert.equal(teacherProfileData.data.permissions.canManageWallet, false);
    assert.equal(teacherProfileData.data.wallet, undefined);
    const walletPath = profilePath + '/wallet/transactions';
    const officeCredit = await call(office, 'Office Staff', walletPath, 'POST', { type: 'credit', amount: 100 });
    assert.equal(officeCredit.status, 201);
    const credited = await officeCredit.json();
    assert.equal(credited.wallet.currentBalance, 100);
    const editPath = walletPath + '/' + credited.wallet.recentTransactions[0].id;
    assert.equal((await call(office, 'Office Staff', editPath, 'PUT', { remark: 'Office deposit' })).status, 200);
    for (const [actor, role] of [[admin, 'Admin'], [coordinator, 'Coordinator'], [principal, 'Principal']]) {
      assert.equal((await call(actor, role, walletPath, 'POST', { type: 'debit', amount: 10 })).status, 201);
    }
    for (const [actor, role] of [[teacherUser, 'Teacher'], [hod, 'HOD'], [parent, 'Parent']]) {
      assert.equal((await call(actor, role, walletPath, 'POST', { type: 'credit', amount: 1 })).status, 403);
      assert.equal((await call(actor, role, editPath, 'PUT', { remark: 'Denied' })).status, 403);
    }
    const officeProfile = (await (await call(office, 'Office Staff', profilePath)).json()).data;
    assert.equal(officeProfile.permissions.canManageWallet, true);
    assert.equal(officeProfile.wallet.currentBalance, 70);
    assert.equal(officeProfile.wallet.recentTransactions.find(tx => tx.id === credited.wallet.recentTransactions[0].id).creditRemark, 'Office deposit');
    const hodStudent = (await (await call(hod, 'HOD', '/students/' + fromRule)).json()).student;
    assert.equal(hodStudent.wallet, undefined);
    assert.equal(hodStudent.walletTransactions, undefined);

    const ownRoster = await (await call(teacherUser, 'Teacher', '/teachers/my-students')).json();
    assert.deepEqual(ownRoster.students.map(student => student._id), [String(fromRule), String(manuallyAdded)]);
    const otherRoster = await (await call(otherTeacher, 'Teacher', '/teachers/my-students')).json();
    assert.deepEqual(otherRoster.students, []);
    assert.equal((await call(parent, 'Parent', '/teachers/my-students')).status, 403);
    const otherEndpoint = '/teachers/' + secondTeacherProfile + '/student-audience';
    const onlyManual = { audienceCriteria: [], customStudents: [String(fromRule)] };
    const search = await (await call(admin, 'Admin', otherEndpoint + '/search?search=Sample%20A')).json();
    assert.equal(search.students[0].alreadyAssigned, true);
    const blockedPreview = await (await call(admin, 'Admin', otherEndpoint + '/preview', 'POST', onlyManual)).json();
    assert.equal(blockedPreview.totalStudents, 0);
    assert.equal(blockedPreview.blockedStudents[0]._id, String(fromRule));
    const blockedSave = await (await call(admin, 'Admin', otherEndpoint, 'PUT', onlyManual)).json();
    assert.deepEqual(blockedSave.students, []);
    assert.equal(blockedSave.blockedStudents[0]._id, String(fromRule));
    assert.equal((await call(admin, 'Admin', endpoint, 'PUT', { audienceCriteria: [], customStudents: [] })).status, 200);
    assert.deepEqual((await (await call(admin, 'Admin', endpoint)).json()).students, []);
    assert.deepEqual((await (await call(admin, 'Admin', profilePath)).json()).data.assignedTeachers, []);
    const attempts = await Promise.all([endpoint, otherEndpoint].map(path => call(admin, 'Admin', path, 'PUT', onlyManual)));
    assert.ok(attempts.every(response => response.status === 200));
    const rosters = await Promise.all(attempts.map(response => response.json()));
    assert.deepEqual(rosters.map(roster => roster.students.length).sort(), [0, 1]);
    assert.equal(await Teacher.countDocuments({ 'studentAudience.assignedStudents': fromRule }), 1);
    const classAudience = {
      selectionType: 'custom',
      audienceCriteria: [{ selectionType: 'subDepartment', targetDepartment: String(department), targetSubDepartments: [String(shakha)] }],
      customStudents: [String(fromRule), String(manuallyAdded), String(leftOut)]
    };
    const classPreviewResponse = await call(admin, 'Admin', '/classes/preview-students', 'POST', classAudience);
    assert.equal(classPreviewResponse.status, 200);
    const classPreview = await classPreviewResponse.json();
    assert.deepEqual(classPreview.students.map(student => student._id), [String(fromRule), String(manuallyAdded)]);
    const classResponse = await call(admin, 'Admin', '/classes', 'POST', {
      className: 'Mixed audience class', subject: 'Sanskrit', classTeacher: teacherUser, ...classAudience
    });
    const createdClass = await classResponse.json();
    assert.equal(classResponse.status, 201, JSON.stringify(createdClass));
    assert.deepEqual(createdClass.data.class.students.map(row => row.student._id).sort(), [String(fromRule), String(manuallyAdded)].sort());
    assert.equal((await call(teacherUser, 'Teacher', '/classes/preview-students', 'POST', classAudience)).status, 403);
    const invalidClassAudience = { ...classAudience, audienceCriteria: [{ selectionType: 'subDepartment' }] };
    assert.equal((await call(admin, 'Admin', '/classes/preview-students', 'POST', invalidClassAudience)).status, 400);
    assert.equal((await call(admin, 'Admin', '/classes', 'POST', {
      className: 'Invalid class audience', subject: 'Sanskrit', ...invalidClassAudience
    })).status, 400);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
