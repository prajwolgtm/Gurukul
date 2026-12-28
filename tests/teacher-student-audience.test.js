import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import profileRouter from '../routes/student-profile.routes.js';
import teacherRouter from '../routes/teacher-management.routes.js';
import examRouter from '../routes/exam-management.routes.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';

test('a teacher profile saves the same active roster as the exam custom audience preview', async () => {
  const mongo = await MongoMemoryServer.create();
  let server;
  try {
    process.env.JWT_SECRET = 'local-teacher-audience-test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const id = () => new mongoose.Types.ObjectId();
    const admin = id(), teacherUser = id(), otherTeacher = id(), parent = id(), department = id(), shakha = id();
    const teacher = id(), fromRule = id(), manuallyAdded = id(), leftOut = id();
    await User.collection.insertMany([
      { _id: admin, role: 'Admin' }, { _id: teacherUser, role: 'Teacher', fullName: 'Sample Teacher' },
      { _id: otherTeacher, role: 'Teacher' }, { _id: parent, role: 'Parent' }
    ]);
    await Teacher.collection.insertOne({ _id: teacher, user: teacherUser, employeeId: 'SAMPLE-1' });
    await Student.collection.insertMany([
      { _id: fromRule, fullName: 'Sample A', department, subDepartments: [shakha], status: 'active', isActive: true },
      { _id: manuallyAdded, fullName: 'Sample B', status: 'active', isActive: true },
      { _id: leftOut, fullName: 'Sample C', department, subDepartments: [shakha], status: 'leftout', isActive: false }
    ]);
    const app = express().use(express.json()).use('/teachers', teacherRouter).use('/exams', examRouter).use('/profiles', profileRouter);
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const call = (actor, role, path, method = 'GET', body) => fetch('http://127.0.0.1:' + server.address().port + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + jwt.sign({ id: String(actor), role }, process.env.JWT_SECRET)
      },
      body: body && JSON.stringify(body)
    });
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
    assert.equal((await call(admin, 'Admin', endpoint, 'PUT', { audienceCriteria: [], customStudents: [] })).status, 200);
    assert.deepEqual((await (await call(admin, 'Admin', endpoint)).json()).students, []);
    assert.deepEqual((await (await call(admin, 'Admin', profilePath)).json()).data.assignedTeachers, []);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
