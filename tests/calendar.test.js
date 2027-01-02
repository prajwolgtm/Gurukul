import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import router from '../routes/calendar.routes.js';
import classes from '../routes/classes.routes.js';
import classAttendance from '../routes/class-attendance.routes.js';
import SubjectClass from '../models/SubjectClass.js';
import CalendarEvent from '../models/CalendarEvent.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { bengaluruPanchang, bengaluruTithis } from '../utils/calendarDates.js';

test('Bengaluru tithis use local sunrise and cover the whole Gregorian year', () => {
  const year = bengaluruTithis(2027);
  assert.equal(year.length, 365);
  assert.deepEqual(year.slice(1, 3).map(day => day.title), ['Dashami', 'Ekadashi']);
  assert.equal(year[6].title, 'Amavasya');
  assert.equal(year[6].noClasses, true);
  assert.equal(year.at(-1).date, '2027-12-31');
  assert.equal(bengaluruTithis(2028).length, 366);
  const january = bengaluruPanchang('2027-01-02', '2027-01-04');
  assert.deepEqual(january.map(day => day.nakshatra), ['Swati', 'Vishakha']);
});

test('annual import preserves corrections and birthdays and duties respect calendar access', async () => {
  process.env.JWT_SECRET = 'isolated-calendar-test';
  const mongo = await MongoMemoryServer.create();
  let server;
  try {
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    await CalendarEvent.createIndexes();
    const actors = Object.fromEntries(['Admin', 'Coordinator', 'Principal', 'Office Staff', 'Parent', 'Teacher', 'other teacher'].map(role =>
      [role, new mongoose.Types.ObjectId()]));
    await User.collection.insertMany(Object.entries(actors).map(([name, _id]) => ({
      _id, fullName: name, role: name === 'other teacher' ? 'Teacher' : name, isActive: true
    })));
    const student = new mongoose.Types.ObjectId();
    const dateOfBirth = new Date('2012-01-04T18:30:00Z');
    await Student.collection.insertMany([
      { _id: student, fullName: 'Assigned student', isActive: true, status: 'active', dateOfBirth },
      { fullName: 'Another student', isActive: true, status: 'active', dateOfBirth },
      { fullName: 'Former student', isActive: true, status: 'leftout', dateOfBirth }
    ]);
    await Teacher.collection.insertOne({
      user: actors.Teacher, status: 'active', dateOfBirth, studentAudience: { assignedStudents: [student] }
    });
    const app = express();
    app.use(express.json());
    app.use('/calendar', router);
    app.use('/classes', classes);
    app.use('/class-attendance', classAttendance);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    async function call(actor, path, method = 'GET', body, root = '/calendar') {
      const role = actor === 'other teacher' ? 'Teacher' : actor;
      const token = jwt.sign({ id: String(actors[actor]), role }, process.env.JWT_SECRET);
      const response = await fetch('http://127.0.0.1:' + server.address().port + root + path, {
        method, body: body ? JSON.stringify(body) : undefined,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }
      });
      return { status: response.status, data: response.status === 204 ? null : await response.json() };
    }
    const list = actor => call(actor, '?month=2027-01').then(result => result.data.entries);
    assert.equal((await call('Parent', '?month=2027-01')).status, 403);
    assert.equal((await call('Admin', '?month=2027-13')).status, 400);
    assert.equal((await call('Office Staff', '/panchang/2027', 'POST')).status, 403);
    const beforeImport = await call('Admin', '/planning?month=2027-01');
    assert.deepEqual(beforeImport.data.amavasyaDates, ['2027-01-07']);
    assert.equal((await list('Admin')).find(entry => entry.kind === 'nakshatra' && entry.date === '2027-01-02').title, 'Swati');
    assert.equal((await call('Coordinator', '/panchang/2027', 'POST')).data.added, 365);

    const january = await list('Admin');
    const amavasya = january.find(entry => entry.title === 'Amavasya');
    assert.equal(amavasya.date, '2027-01-07');
    assert.equal((await call('Principal', '/events/' + amavasya._id, 'PUT', { ...amavasya, date: '2027-01-08' })).status, 200);
    const dashami = january.find(entry => entry.title === 'Dashami');
    assert.equal((await call('Admin', '/events/' + dashami._id, 'DELETE')).status, 204);
    assert.equal((await call('Admin', '/panchang/2027', 'POST')).data.added, 0);
    const edited = await list('Admin');
    assert.equal(edited.find(entry => entry._id === amavasya._id).date, '2027-01-08');
    assert.equal(edited.some(entry => entry._id === dashami._id), false);
    const afterMove = await call('Admin', '/planning?month=2027-01');
    assert.deepEqual(afterMove.data.amavasyaDates, ['2027-01-08']);

    const classData = {
      className: 'Calendar test class', subject: 'Veda', academicInfo: { academicYear: '2027-2028' },
      schedule: { sessionDates: ['2027-07-05', '2027-06-01', '2027-06-01'], dayOfWeek: ['sunday'], room: 'Hall A' }
    };
    const created = await call('Admin', '/', 'POST', classData, '/classes');
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const classId = created.data.data.class._id;
    assert.deepEqual(created.data.data.class.schedule.sessionDates, ['2027-06-01', '2027-07-05']);
    assert.deepEqual(created.data.data.class.schedule.dayOfWeek, []);
    const invalidDate = await call('Admin', '/' + classId, 'PUT', { schedule: { sessionDates: ['2027-06-31'] } }, '/classes');
    assert.equal(invalidDate.status, 400);
    const editedClass = await call('Admin', '/' + classId, 'PUT', { schedule: { sessionDates: ['2027-07-05'] } }, '/classes');
    assert.equal(editedClass.status, 200);
    assert.equal(editedClass.data.data.class.schedule.room, 'Hall A');
    assert.deepEqual((await SubjectClass.findById(classId)).schedule.sessionDates.toObject(), ['2027-07-05']);
    const offDay = await call('Admin', '/mark', 'POST', {
      classId, date: '2027-06-01', attendanceType: 'school-holiday'
    }, '/class-attendance');
    assert.equal(offDay.status, 400);
    assert.match(offDay.data.message, /not scheduled/);
    const legacy = await call('Admin', '/', 'POST', {
      ...classData, className: 'Existing weekday format', schedule: { dayOfWeek: ['tuesday'] }
    }, '/classes');
    assert.equal(legacy.status, 201);
    assert.deepEqual(legacy.data.data.class.schedule.dayOfWeek, ['tuesday']);
    assert.equal(legacy.data.data.class.schedule.sessionDates, undefined);

    const duty = { title: 'Morning preparation', details: 'Prepare the hall.', date: '2027-01-31', assignedTo: actors.Teacher };
    assert.equal((await call('Coordinator', '/tasks', 'POST', duty)).status, 201);
    assert.equal((await call('Teacher', '/tasks', 'POST', duty)).status, 403);
    const teacherEntries = await list('Teacher');
    assert.deepEqual(teacherEntries.filter(entry => entry.kind === 'birthday').map(entry => entry.title).sort(), ['Assigned student', 'Teacher']);
    assert.equal(teacherEntries.find(entry => entry.title === 'Assigned student').date, '2027-01-05');
    assert.equal(teacherEntries.find(entry => entry.kind === 'task').date, '2027-01-31');
    const otherEntries = await list('other teacher');
    assert.equal(otherEntries.some(entry => entry.kind === 'task' || entry.personType === 'student'), false);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
