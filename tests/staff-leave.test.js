import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import router from '../routes/requests.routes.js';
import examRouter from '../routes/exam-management.routes.js';
import Subject from '../models/Subject.js';
import Exam from '../models/Exam.js';
import Student from '../models/Student.js';
import SubDepartment from '../models/SubDepartment.js';
import User from '../models/User.js';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Notification from '../models/Notification.js';
import { generateQRPass } from '../utils/qrCodeGenerator.js';
import '../models/Batch.js';
import { requestParentContact } from '../utils/leaveAccess.js';

test('staff can request for parents without bypassing scope, approval or parent isolation', async () => {
  process.env.JWT_SECRET = 'isolated-test-secret';
  const mongo = await MongoMemoryReplSet.create();
  let server;
  try {
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    const id = () => new mongoose.Types.ObjectId();
    const admin = id(), principal = id(), coordinator = id(), parent = id(), otherParent = id(), branch = id(), student = id(), other = id();
    const actors = { Admin: admin, Principal: principal, Coordinator: coordinator, Parent: parent, Security: id(), Teacher: id(), HOD: id(), 'Office Staff': id() };
    await User.collection.insertMany([
      ...Object.entries(actors).map(([role, _id]) => ({ _id, role, fullName: role, email: `${_id}@example.test` })),
      { _id: otherParent, role: 'Parent', fullName: 'Other Parent', email: `${otherParent}@example.test` }
    ]);
    await SubDepartment.collection.insertOne({ _id: branch, coordinator });
    await Student.collection.insertMany([
      { _id: student, fullName: 'Example Child', admissionNo: '1/2026', status: 'active', isActive: true, subDepartments: [branch], linkedStudent: parent },
      { _id: other, fullName: 'Outside Branch', admissionNo: '2/2026', status: 'active', isActive: true, subDepartments: [] }
    ]);
    const app = express(); app.use(express.json()); app.use('/requests', router); app.use('/requests/exams', examRouter);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const call = async (role, path, body, userId = actors[role], method = body ? 'POST' : 'GET') => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/requests${path}`, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ id: String(userId), role }, process.env.JWT_SECRET)}` },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: response.status, body: await response.json() };
    };
    const payload = { studentId: String(student), leaveType: 'personal', startDate: '2099-01-01', endDate: '2099-01-02', startTime: '10:00', endTime: '17:00', reason: 'Family visit', emergencyContact: { name: 'Actual Parent', phone: '9800000000' }, status: 'approved' };
    for (const role of ['Parent', 'Security', 'Teacher', 'HOD']) assert.equal((await call(role, '/leave/on-behalf', payload)).status, 403);
    assert.equal((await call('Coordinator', '/leave/on-behalf', { ...payload, studentId: String(other) }, coordinator)).status, 403);
    assert.equal((await call('Admin', '/leave/on-behalf', { ...payload, startDate: '2099-02-30' })).status, 400);
    assert.equal((await call('Admin', '/leave/on-behalf', { ...payload, endDate: '2098-01-01' })).status, 400);
    assert.equal((await call('Admin', '/leave/on-behalf', { ...payload, startTime: '25:00' })).status, 400);
    const list = await call('Coordinator', '/leave/on-behalf/students', undefined, coordinator);
    assert.deepEqual(list.body.students.map(s => s._id), [String(student)]);
    assert.equal((await call('Admin', '/leave/on-behalf/students?search=.*')).body.students.length, 0);
    const initialRequests = [['Admin', admin], ['Principal', principal], ['Coordinator', coordinator]];
    for (const [index, [role, actor]] of initialRequests.entries()) {
      const result = await call(role, '/leave/on-behalf', {
        ...payload, startDate: '2099-01-0' + (index * 2 + 1), endDate: '2099-01-0' + (index * 2 + 2)
      }, actor);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(result.body.leaveRequest.status, 'pending');
      assert.equal(result.body.leaveRequest.requestedBy, String(actor));
      assert.equal(result.body.leaveRequest.qrPass?.qrData, null);
      assert.equal(requestParentContact(result.body.leaveRequest).name, 'Actual Parent');
    }
    assert.equal((await call('Admin', '/leave/on-behalf', payload, admin)).status, 409);
    const parallelPayload = { ...payload, studentId: String(other) };
    const overlapResponses = await Promise.all([call('Admin', '/leave/on-behalf', parallelPayload, admin), call('Principal', '/leave/on-behalf', parallelPayload, principal)]);
    assert.deepEqual(overlapResponses.map(response => response.status).sort(), [201, 409]);
    const owned = await call('Parent', '/leave', undefined, parent);
    assert.equal(owned.body.data.length, 3);
    assert.equal((await call('Parent', '/leave', undefined, otherParent)).body.data.length, 0);
    const requestId = owned.body.data[0].id;
    const approval = await call('Coordinator', `/leave/${requestId}/review`, { action: 'approve' }, coordinator, 'PUT');
    assert.equal(approval.status, 200, JSON.stringify(approval.body));
    const approved = await LeaveRequest.findById(requestId);
    assert.ok(approved.qrPass.qrData);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.qrPass.entryTime, null);
    const parentView = await call('Parent', '/leave', undefined, parent);
    assert.ok(parentView.body.data.find(r => r.id === requestId).qrPass.qrData);
    const parentCreated = await call('Parent', '/leave', { ...payload, startDate: '2099-01-10', endDate: '2099-01-11', studentId: String(other) }, parent);
    assert.equal(parentCreated.status, 201, JSON.stringify(parentCreated.body));
    const ownRequest = await LeaveRequest.findById(parentCreated.body.leaveRequest.id);
    assert.equal(String(ownRequest.student), String(student));
    assert.equal(ownRequest.onBehalfOfParent, false);
    const gateView = await call('Security', `/verify-qr/${approved.requestId}`);
    assert.equal(gateView.status, 200, JSON.stringify(gateView.body));
    assert.equal(gateView.body.request.parent.name, 'Actual Parent');
    assert.equal(gateView.body.summary.approvals.request.name, 'Coordinator');
    const pickup = await call('Security', '/verify-qr', { qrData: approved.qrPass.qrData, action: 'entry' });
    assert.equal(pickup.body.gateDecision.action, 'parent_pickup_entry');
    assert.equal(pickup.body.request.approvals.studentExit, null);
    assert.equal(pickup.status, 200, JSON.stringify(pickup.body));
    for (const role of ['Admin', 'Principal', 'Coordinator', 'Office Staff']) {
      assert.ok(await Notification.exists({ subjectId: approved._id, recipient: actors[role], action: 'gate_entered' }));
    }
    const visit = {
      studentId: String(student), visitType: 'meet_student', preferredDate: '2099-01-01',
      startTime: '10:00', endTime: '11:00', purpose: 'Family visit', numberOfVisitors: 2,
      emergencyContact: payload.emergencyContact
    };
    assert.equal((await call('Security', '/visit/on-behalf', visit)).status, 403);
    assert.equal((await call('Coordinator', '/visit/on-behalf', { ...visit, studentId: String(other) }, coordinator)).status, 403);
    assert.equal((await call('Admin', '/visit/on-behalf', { ...visit, endTime: '09:00' })).status, 400);
    assert.equal((await call('Coordinator', '/visit/on-behalf', visit, coordinator)).status, 409);
    const created = await call('Coordinator', '/visit/on-behalf', { ...visit, preferredDate: '2099-01-12' }, coordinator);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.visitRequest.status, 'pending');
    const visitId = created.body.visitRequest._id;
    const reviewed = await call('Coordinator', `/visit/${visitId}/review`, { action: 'approve' }, coordinator, 'PUT');
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
    const visits = await call('Parent', '/visit', undefined, parent);
    assert.ok(visits.body.data.find(item => item.id === visitId)?.qrPass?.qrData);
    assert.equal((await call('Parent', '/visit', undefined, otherParent)).body.data.length, 0);
    const parentVisit = await call('Parent', '/visit', {
      visitType: 'meet_student', preferredDate: '2099-01-13', purpose: 'Visit child',
      preferredStartTime: '09:00', preferredEndTime: '10:00',
      visitors: [{ name: 'Parent', relationship: 'parent' }]
    }, parent);
    assert.equal(parentVisit.status, 201, JSON.stringify(parentVisit.body));
    const pendingVisit = parentVisit.body.visitRequest.id;
    assert.equal((await call('Admin', `/visit/${pendingVisit}/review`, { action: 'approve' }, admin, 'PUT')).status, 400);
    assert.equal((await call('Admin', `/visit/${pendingVisit}/review`, { action: 'approve', approvedStartTime: '12:00', approvedEndTime: '13:00' }, admin, 'PUT')).status, 200);
    const detailed = { ...visit, preferredDate: '2099-01-14', meetingTargets: ['veda_office','student'], visitReason: 'regular',
      visitors: [{name:'Parent One'}, {name:'Parent Two'}], wantsShortOuting: true, vehicleDetails: 'TEST 123' };
    assert.equal((await call('Coordinator','/visit/on-behalf',{...detailed,visitors:[]},coordinator)).status,400);
    const detailedResult = await call('Coordinator','/visit/on-behalf',detailed,coordinator);
    assert.equal(detailedResult.status,201,JSON.stringify(detailedResult.body));
    const detailedId = detailedResult.body.visitRequest._id;
    const detailedApproval = await call('Coordinator', `/visit/${detailedId}/review`, { action: 'approve', comments: 'Approved with outing pass required' }, coordinator, 'PUT');
    assert.equal(detailedApproval.status, 200, JSON.stringify(detailedApproval.body));
    await VisitRequest.updateOne({ _id: detailedId }, { $set: {
      approvedDate: new Date(), approvedStartTime: '00:00', approvedEndTime: '23:59'
    } });
    const visitPass = (await VisitRequest.findById(detailedId)).qrPass.qrData;
    const visitorEntry = await call('Security', '/verify-qr', { qrData: visitPass, action: 'entry' });
    assert.equal(visitorEntry.status, 200, JSON.stringify(visitorEntry.body));
    assert.equal(visitorEntry.body.gateDecision.action, 'visitor_entry');
    assert.equal(visitorEntry.body.request.visitDetails.numberOfVisitors, 2);
    assert.deepEqual(visitorEntry.body.request.visitDetails.visitors.map(visitor => visitor.name), ['Parent One', 'Parent Two']);
    assert.equal(visitorEntry.body.request.approvals.request.note, 'Approved with outing pass required');
    const outingApproval = await call('Coordinator', `/gate/visit/${detailedId}/approve-child-exit`, {
      expectedDropDate: '2099-01-01', expectedDropTime: '12:00', notes: 'Return before lunch'
    }, coordinator, 'PUT');
    assert.equal(outingApproval.status, 200, JSON.stringify(outingApproval.body));
    const outing = await VisitRequest.findById(detailedId);
    assert.equal(outing.reviewComments, 'Approved with outing pass required');
    assert.ok(outing.qrPass.childExitPass.qrData);
    assert.ok(outing.qrPass.childReturnPass.qrData);
    const studentExit = await call('Security', '/verify-qr', { qrData: outing.qrPass.childExitPass.qrData, action: 'entry' });
    assert.equal(studentExit.status, 200);
    assert.equal(studentExit.body.gateDecision.action, 'student_exit');
    assert.equal(studentExit.body.request.approvals.studentExit.note, 'Return before lunch');
    const visitorStillInside = await call('Security', '/verify-qr', { qrData: visitPass, action: 'entry' });
    assert.equal(visitorStillInside.body.gateDecision.action, 'visitor_already_inside');
    assert.equal(visitorStillInside.body.gateDecision.canRecordVisitorExit, false);
    const studentReturn = await call('Security', '/verify-qr', { qrData: outing.qrPass.childReturnPass.qrData, action: 'entry' });
    assert.equal(studentReturn.status, 200);
    assert.equal(studentReturn.body.gateDecision.action, 'student_return');
    assert.equal(studentReturn.body.gateDecision.canRecordVisitorExit, false);
    const history = await call('Security','/gate/history?period=day');
    assert.equal(history.status,200,JSON.stringify(history.body));
    const recorded = history.body.data.find(r=>r.id===detailedId);
    assert.equal(recorded.visitors.length,2);
    assert.equal(recorded.gateActors.entry.fullName, 'Security');
    assert.ok(history.body.lastVisit);
    assert.equal((await call('Parent','/gate/history',undefined,otherParent)).body.total,0);
    assert.ok((await call('Parent','/gate/history',undefined,parent)).body.data.some(r=>r.id===detailedId));
    assert.equal((await call('Teacher','/gate/history')).status,403);
    const visitorExit = await call('Security', '/verify-qr', { qrData: visitPass, action: 'exit' });
    assert.equal(visitorExit.status, 200);
    assert.equal(visitorExit.body.gateDecision.action, 'visitor_exit');
    const completed = await call('Parent', '/visit?status=completed', undefined, parent);
    const completedVisit = completed.body.data.find(item => item.id === detailedId);
    assert.equal(completedVisit.status, 'completed');
    assert.equal(completedVisit.qrPass.qrData, null);
    assert.equal(completedVisit.qrPass.childReturnPass, null);
    const gateAlerts = await Notification.find({ recipient: actors['Office Staff'], action: /^gate_/ }).lean();
    assert.ok(gateAlerts.some(row => row.action === 'gate_exited_together'));
    assert.ok(gateAlerts.some(row => row.action === 'gate_exited'));
    assert.ok(await Notification.exists({ subjectId: ownRequest._id, recipient: actors['Office Staff'], action: 'submitted' }));
    assert.ok(await Notification.exists({ subjectId: requestId, recipient: parent, action: 'approved' }));

    async function prepareReturn(request, minutes) {
      const now = Date.now();
      const expectedDropAt = new Date(now - minutes * 60000);
      const returnPass = await generateQRPass(request, 'leave', {
        phase: 'child_return', validUntil: new Date(expectedDropAt.getTime() + 30 * 60000)
      });
      await LeaveRequest.updateOne({ _id: request._id }, { $set: {
        status: 'approved', 'qrPass.entryTime': new Date(now - 2 * 86400000),
        'qrPass.exitTime': new Date(now - 2 * 86400000), 'qrPass.childOutTime': new Date(now - 2 * 86400000),
        'qrPass.expectedDropAt': expectedDropAt, 'qrPass.childReturnPass': returnPass
      } });
      return returnPass.qrData;
    }
    const onTime = await prepareReturn(await LeaveRequest.findById(owned.body.data[1].id), -5);
    assert.equal((await call('Security', '/verify-qr', { qrData: onTime })).status, 200);
    const ordinary = await prepareReturn(approved, 10);
    const acceptedLate = await call('Security', '/verify-qr', { qrData: ordinary });
    assert.equal(acceptedLate.status, 200, JSON.stringify(acceptedLate.body));
    assert.ok(acceptedLate.body.request.leaveDetails.childReturnLateByMinutes >= 10);
    assert.equal(acceptedLate.body.request.redAlert, false);
    const overdue = await prepareReturn(ownRequest, 31);
    const blocked = await call('Security', '/verify-qr', { qrData: overdue });
    assert.equal(blocked.status, 410, JSON.stringify(blocked.body));
    assert.match(blocked.body.message, /Veda Office/);
    assert.equal(blocked.body.gateDecision.action, 'student_return_blocked');
    assert.equal((await call('Security', '/verify-qr', { qrData: overdue })).status, 410);
    assert.equal((await LeaveRequest.findById(ownRequest._id)).qrPass.childReturnTime, null);
    const reissue = `/gate/leave/${ownRequest._id}/reissue-return`;
    assert.equal((await call('Security', reissue, {}, actors.Security, 'PUT')).status, 403);
    assert.equal((await call('Office Staff', `/leave/${ownRequest._id}/review`, { action: 'approve' }, actors['Office Staff'], 'PUT')).status, 403);
    const lateOverlap = await call('Admin', '/leave/on-behalf', { ...payload, startDate: '2099-02-01', endDate: '2099-02-02' }, admin);
    assert.equal(lateOverlap.status, 409);
    assert.match(lateOverlap.body.message, /already out/);
    const renewed = await call('Office Staff', reissue, {}, actors['Office Staff'], 'PUT');
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    const replacement = renewed.body.qrPass.childReturnPass.qrData;
    assert.notEqual(replacement, overdue);
    assert.equal((await call('Security', '/verify-qr', { qrData: overdue })).status, 404);
    const [lateA, lateB] = await Promise.all([0, 1].map(() => call('Security', '/verify-qr', { qrData: replacement })));
    assert.equal([lateA, lateB].filter(row => row.status === 200).length, 1);
    const lateReturn = [lateA, lateB].find(row => row.status === 200).body;
    assert.equal(lateReturn.request.redAlert, true);
    assert.equal(lateReturn.gateDecision.action, 'student_return');
    assert.equal(lateReturn.request.approvals.lateReturn.name, 'Office Staff');
    const recordedReturn = await LeaveRequest.findById(ownRequest._id);
    assert.equal(String(recordedReturn.qrPass.returnOverrideBy), String(actors['Office Staff']));
    assert.equal(String(recordedReturn.gateActors.childReturn), String(actors.Security));
    for (const role of ['Admin', 'Principal', 'Coordinator', 'Office Staff']) {
      const delivered = await Notification.find({ subjectId: ownRequest._id, recipient: actors[role], action: /^gate_/ }).lean();
      assert.deepEqual(delivered.map(row => row.action).sort(), ['gate_return_blocked', 'gate_returned_overdue']);
    }
    assert.equal(await Notification.countDocuments({ recipient: parent, action: /^gate_/ }), 0);
    const register = await call('Security', '/gate/history/register');
    assert.equal(register.status, 200, JSON.stringify(register.body));
    assert.ok(register.body.data.some(row => row.requestId === ownRequest.requestId && row.kind === 'student_return' &&
      row.redAlert && row.actor === 'Security' && row.student.fullName === 'Example Child'));
    assert.ok(register.body.data.some(row => row.kind === 'return_authorized' && row.actor === 'Office Staff'));
    assert.ok(register.body.data.some(row => row.kind === 'return_blocked'));
    assert.ok(!register.body.data.some(row => row.requestId === ownRequest.requestId && row.kind === 'parent_entry'));
    const allRegister = await call('Security', '/gate/history/register?date=all');
    assert.ok(allRegister.body.data.some(row => row.requestId === ownRequest.requestId && row.kind === 'parent_entry'));
    assert.equal((await call('Parent', '/gate/history/register')).status, 403);
    const profileHistory = await call('Admin', `/gate/history?studentId=${student}`);
    assert.ok(profileHistory.body.data.find(row => row.id === String(ownRequest._id)).blockedReturnAt);
    const unused = await Subject.create({name:'Unused archived',code:'UA1',isActive:false});
    const linked = await Subject.create({name:'Linked archived',code:'LA1',isActive:false});
    await Exam.collection.insertOne({subjects:[{subject:linked._id}]});
    assert.equal((await call('Admin',`/exams/subjects/${unused._id}?permanent=true`,undefined,admin,'DELETE')).status,200);
    assert.equal((await call('Admin',`/exams/subjects/${linked._id}?permanent=true`,undefined,admin,'DELETE')).status,409);
    assert.ok(await Subject.exists({_id:linked._id}));
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect(); await mongo.stop();
  }
});
