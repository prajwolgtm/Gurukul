import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import router from '../routes/dashboard.routes.js';
import Department from '../models/Department.js';
import SubDepartment from '../models/SubDepartment.js';
import Student from '../models/Student.js';

test('dashboard totals and department breakdown count only active student records', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const id = () => new mongoose.Types.ObjectId();
    const rigveda = id(), yajurveda = id(), shakha = id(), secondShakha = id();
    await Department.collection.insertMany([{ _id: rigveda, name: 'Rigveda' }, { _id: yajurveda, name: 'Yajurveda' }]);
    await SubDepartment.collection.insertMany([
      { _id: shakha, name: 'Shakala', department: rigveda },
      { _id: secondShakha, name: 'Bashkala', department: rigveda }
    ]);
    await Student.collection.insertMany([
      { department: rigveda, subDepartments: [shakha, shakha, secondShakha], status: 'active', isActive: true },
      { department: yajurveda, status: 'active', isActive: true },
      { status: 'active', isActive: true },
      { department: rigveda, subDepartments: [shakha], status: 'leftout', isActive: true },
      { department: yajurveda, status: 'graduated', isActive: true },
      { department: yajurveda, status: 'transferred', isActive: true },
      { department: rigveda, status: 'active', isActive: false },
      { department: rigveda, isActive: true }
    ]);
    const handler = router.stack.find(layer => layer.route?.path === '/summary').route.stack.at(-1).handle;
    const summary = async () => {
      let output, status = 200;
      await handler({ user: { id: id(), role: 'Admin' }, query: { academicYear: '2026-2027' } }, {
        status(code) { status = code; return this; },
        json(data) { output = data; }
      });
      assert.equal(status, 200, JSON.stringify(output));
      return output.data.statistics.students;
    };
    const students = await summary();
    assert.equal(students.active, 3);
    assert.deepEqual(Object.fromEntries(students.byDepartment.map(row => [row.department || 'Unassigned', row.count])),
      { Rigveda: 1, Yajurveda: 1, Unassigned: 1 });
    assert.deepEqual(students.byDepartment.find(row => row.department === 'Rigveda').shakhas.map(row => [row.name, row.count]),
      [['Bashkala', 1], ['Shakala', 1]]);
    assert.deepEqual(students.byDepartment.find(row => row.department === 'Yajurveda').shakhas, [{ id: null, name: undefined, count: 1 }]);
    await Student.collection.updateMany({ status: 'active' }, { $set: { isActive: false } });
    const none = await summary();
    assert.equal(none.active, 0);
    assert.deepEqual(none.byDepartment, []);
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
});
