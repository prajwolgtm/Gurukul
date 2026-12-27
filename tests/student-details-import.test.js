import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admissionKey, planStudentUpdates } from '../scripts/import-student-details.js';

test('compact and slash admission numbers match without changing stored identity', () => {
  assert.equal(admissionKey('2024042'), admissionKey('042/2024'));
  assert.notEqual(admissionKey('2024042'), admissionKey('42/2025'));
  const record = { values: { admissionNo: '2024042', fullName: 'Test Student', fatherName: 'Updated Parent' }, issues: [] };
  const student = { _id: 'test', admissionNo: '42/2024', fullName: 'Test Student', guardianEmail: 'existing@example.test', fatherName: 'Old Parent' };
  const [plan] = planStudentUpdates([record], [student]);
  assert.equal(plan.action, 'update');
  assert.deepEqual(plan.changes, { fatherName: 'Updated Parent' });
});

test('mismatched identity and ambiguous admissions require review', () => {
  const record = { values: { admissionNo: '2024042', fullName: 'Test Student' }, issues: [] };
  assert.equal(planStudentUpdates([record], [{ admissionNo: '42/2024', fullName: 'Someone Else' }])[0].action, 'review');
  assert.equal(planStudentUpdates([record], [{ admissionNo: '42/2024' }, { admissionNo: '042/2024' }])[0].action, 'review');
  assert.equal(planStudentUpdates([record], [])[0].action, 'review');
});

test('unchanged data is idempotent and invalid rows are not applied', () => {
  const values = { admissionNo: '42/2024', fullName: 'Test Student', dateOfBirth: new Date('2011-06-02T00:00:00Z') };
  assert.equal(planStudentUpdates([{ values, issues: [] }], [values])[0].action, 'unchanged');
  assert.equal(planStudentUpdates([{ values, issues: ['Invalid date'] }], [values])[0].action, 'review');
});
