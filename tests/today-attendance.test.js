import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import XLSX from 'xlsx';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import attendance from '../routes/attendance.routes.js';
import profile from '../routes/student-profile.routes.js';
import DailyAttendance from '../models/DailyAttendance.js';
import LeaveRequest from '../models/LeaveRequest.js';
import Student from '../models/Student.js';
import Department from '../models/Department.js';
import SubDepartment from '../models/SubDepartment.js';
import User from '../models/User.js';
import { attendanceDay, loadTodayAttendance } from '../utils/todayAttendance.js';

test('attendance categories show unique students and sick marks persist until profile recovery', async () => {
  const mongo = await MongoMemoryServer.create();
  let server;
  try {
    process.env.JWT_SECRET = 'local-attendance-test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const id = () => new mongoose.Types.ObjectId();
    const admin = id(), teacher = id(), sick = id(), absent = id(), leave = id();
    await User.collection.insertMany([
      { _id: admin, role: 'Admin', fullName: 'Example Admin', email: 'admin@example.test' },
      { _id: teacher, role: 'Teacher', fullName: 'Example Teacher', email: 'teacher@example.test' }
    ]);
    const department = id(), shakha = id();
    await Department.collection.insertOne({ _id: department, name: 'Rigveda', code: 'RV' });
    await SubDepartment.collection.insertOne({ _id: shakha, department, name: 'Shaakal', code: 'SHA' });
    await Student.collection.insertMany([sick, absent, leave].map((_id, index) => ({
      _id, fullName: 'Example ' + index, admissionNo: String(index + 1), department, subDepartments: [shakha], status: 'active', isActive: true
    })));
    const { date } = attendanceDay();
    const nextDay = new Date(Date.now() + 86400000);
    await LeaveRequest.collection.insertOne({ student: leave, status: 'approved', startDate: new Date(date), endDate: new Date(date) });
    const app = express().use(express.json()).use('/attendance', attendance).use('/profile', profile);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const call = async (path, payload, actor = admin, role = 'Admin') => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method: payload ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ id: String(actor), role }, process.env.JWT_SECRET) },
        body: payload ? JSON.stringify(payload) : undefined
      });
      const body = await response.json();
      assert.ok(response.status < 500, JSON.stringify(body));
      return { status: response.status, body };
    };
    const mark = (studentId, status, sessionKey = 'prayer_morning') => call('/attendance/mark-session', { studentId, status, sessionKey, date });
    assert.equal((await mark(sick, 'Sick')).status, 200);
    assert.equal((await mark(sick, 'Present')).status, 200);
    assert.equal((await mark(absent, 'Absent')).status, 200);
    assert.equal((await mark(absent, 'Absent', 'yoga')).status, 200);

    const register = (await call('/attendance/daily/' + date)).body.data.attendanceRecords;
    for (const studentId of [absent, leave]) {
      const row = register.find(record => record.student._id === String(studentId));
      assert.equal(row.student.department.name, 'Rigveda');
      assert.equal(row.student.subDepartments[0].name, 'Shaakal');
    }
    assert.equal(register.find(record => record.student._id === String(leave))._id, null);

    const today = (await call('/attendance/today-status')).body.data;
    assert.equal(today.lists.leave[0].id, String(leave));
    assert.equal(today.lists.sick[0].id, String(sick));
    assert.equal(today.lists.absent.length, 1);
    assert.deepEqual(today.sessionOrder.slice(0, 3), ['prayer_morning', 'sandhya', 'yoga']);
    assert.equal(today.lists.absent[0].sessions.length, 2);
    assert.equal((await loadTodayAttendance(nextDay)).lists.sick.length, 1);
    assert.equal((await loadTodayAttendance(nextDay)).lists.absent.length, 0);

    const path = '/profile/' + sick + '/mark-well';
    const lastSickMarkedAt = today.lists.sick[0].markedSickAt;
    assert.equal((await call(path, { lastSickMarkedAt }, teacher, 'Teacher')).status, 403);
    assert.equal((await call(path, { lastSickMarkedAt: new Date(0).toISOString() })).status, 409);
    assert.equal((await call(path, { lastSickMarkedAt })).status, 200);
    assert.equal((await loadTodayAttendance()).lists.sick.length, 0);
    assert.equal((await DailyAttendance.findOne({ student: sick }).lean()).sessions.prayer_morning.status, 'Present');
    assert.equal((await mark(sick, 'Sick', 'yoga')).status, 200);
    assert.equal((await loadTodayAttendance()).lists.sick.length, 1);
    assert.equal((await loadTodayAttendance(new Date('2027-01-01T20:00:00Z'))).date, '2027-01-02');
    const archived = id();
    await Student.collection.insertOne({ _id: archived, fullName: 'Archived Example Student', admissionNo: '44/2024', status: 'leftout', isActive: false });
    const makeRecord = (student, day, status) => ({
      student, attendanceDate: attendanceDay(day).start, sessions: { prayer_morning: { status } }, overallStatus: 'Good'
    });
    await DailyAttendance.collection.insertMany([
      makeRecord(archived, '2025-12-29', 'Absent'),
      makeRecord(absent, '2025-12-31', 'Sick'),
      makeRecord(absent, '2026-01-01', 'Present')
    ]);
    const report = (path, actor = admin, role = 'Admin') =>
      fetch(`http://127.0.0.1:${server.address().port}/attendance/report/daily/${path}`, {
        headers: { Authorization: 'Bearer ' + jwt.sign({ id: String(actor), role }, process.env.JWT_SECRET) }
      });
    const query = '?startDate=2025-12-29&endDate=2025-12-31';
    const workbookResponse = await report('range/excel' + query);
    assert.equal(workbookResponse.status, 200);
    const workbook = XLSX.read(Buffer.from(await workbookResponse.arrayBuffer()));
    const exportRows = XLSX.utils.sheet_to_json(workbook.Sheets['Daily Attendance'], { header: 1 });
    assert.deepEqual(exportRows.slice(3).map(row => [row[0], row[3], row[5]]), [
      ['2025-12-29', 'Archived Example Student', 'A'], ['2025-12-31', 'Example 1', 'S']
    ]);
    const pdf = await report('range/pdf' + query);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.match(pdf.headers.get('content-disposition'), /2025-12-29_to_2025-12-31/);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
    const single = await report('2025-12-29/excel');
    assert.equal(single.status, 200);
    const singleBook = XLSX.read(Buffer.from(await single.arrayBuffer()));
    const singleRows = XLSX.utils.sheet_to_json(singleBook.Sheets['Daily Attendance'], { header: 1 });
    assert.equal(singleRows.find(row => row[3] === 'Example 1')[5], '-');
    assert.equal((await report('range/pdf?startDate=2025-12-31&endDate=2025-12-29')).status, 400);
    assert.equal((await report('2025-02-30/pdf')).status, 400);
    assert.equal((await report('range/pdf' + query, teacher, 'Teacher')).status, 403);

  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
