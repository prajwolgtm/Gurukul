import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import webPush from 'web-push';
import router from '../routes/notifications.routes.js';
import Notification from '../models/Notification.js';
import PushSubscription from '../models/PushSubscription.js';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Student from '../models/Student.js';
import SubDepartment from '../models/SubDepartment.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { notifyRequest, notifyNote } from '../utils/notifications.js';
import { isPushEndpoint } from '../utils/pushDelivery.js';
import { authorizedPushDetails } from '../utils/notificationAccess.js';
import { formatPushPreview } from '../utils/pushLanguage.js';

test('notification access, note visibility and device ownership are enforced', async ({ mock }) => {
  const mongo = await MongoMemoryServer.create();
  let server;
  try {
    process.env.JWT_SECRET = 'notification-integration-test';
    process.env.WEB_PUSH_PUBLIC_KEY = 'test-public';
    process.env.WEB_PUSH_PRIVATE_KEY = 'test-private';
    process.env.WEB_PUSH_CONTACT = 'mailto:test@example.test';
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    await Notification.collection.createIndex({ recipient: 1, eventKey: 1 }, { unique: true });
    await PushSubscription.collection.createIndex({ endpoint: 1 }, { unique: true });
    const id = () => new mongoose.Types.ObjectId();
    const accounts = [
      ['admin', 'Admin'], ['principal', 'Principal'], ['assigned', 'Coordinator'], ['other', 'Coordinator'],
      ['parent', 'Parent'], ['unrelated', 'Parent'], ['teacher', 'Teacher'], ['office', 'Office Staff']
    ].map(([name, role]) => ({ _id: id(), name, role, email: name + '@example.test', isActive: true }));
    const [admin, principal, coordinator, otherCoordinator, parent, unrelatedParent, teacher, office] = accounts;
    await User.collection.insertMany(accounts);
    const branch = id(), student = id(), note = id();
    await SubDepartment.collection.insertOne({ _id: branch, coordinator: coordinator._id });
    const noteRow = { _id: note, visibility: 'management', content: 'Private note fixture', updatedAt: new Date() };
    await Teacher.collection.insertOne({ user: teacher._id, studentAudience: { assignedStudents: [student] } });
    await Student.collection.insertOne({
      _id: student, fullName: 'Test Student', linkedStudent: parent._id, subDepartments: [branch], notes: [noteRow]
    });
    const leave = {
      _id: id(), requestId: 'LEAVE-2026-0001', student, requestedBy: parent._id, createdAt: new Date(),
      reason: 'Private request reason'
    };
    const visit = { ...leave, _id: id(), requestId: 'VISIT-2026-0001' };
    await LeaveRequest.collection.insertOne(leave);
    await VisitRequest.collection.insertOne(visit);

    const app = express().use(express.json()).use('/notifications', router);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const call = async (user, path = '', method = 'GET', body) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/notifications' + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: '1d' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, data: await response.json() };
    };

    await notifyRequest(leave, 'leave', 'submitted', parent._id);
    await notifyRequest(leave, 'leave', 'submitted', parent._id);
    await notifyRequest(visit, 'visit', 'submitted', parent._id);
    await notifyRequest(visit, 'visit', 'approved', principal._id);
    assert.equal((await call(admin)).data.unreadCount, 3);
    assert.equal((await call(principal)).data.unreadCount, 2);
    assert.equal((await call(otherCoordinator)).data.unreadCount, 0);
    assert.equal((await call(coordinator)).data.unreadCount, 3);
    assert.equal((await call(unrelatedParent)).data.unreadCount, 0);
    const teacherInbox = await call(teacher);
    assert.equal(teacherInbox.status, 200);
    assert.equal(teacherInbox.data.unreadCount, 3);
    assert.ok(teacherInbox.data.items.every(item => item.url === '/students/' + student + '/profile#student-requests'));
    assert.equal((await call(office)).data.unreadCount, 3);
    const leaveAlert = await Notification.findOne({ recipient: admin._id, kind: 'leave' }).lean();
    const leaveDetails = await authorizedPushDetails(leaveAlert, admin);
    assert.deepEqual(formatPushPreview(leaveDetails, 'en'), {
      id: String(leaveAlert._id), title: 'New leave request', body: 'Student: Test Student'
    });
    assert.deepEqual(formatPushPreview(leaveDetails, 'kn'), {
      id: String(leaveAlert._id), title: 'ಹೊಸ ರಜೆ ವಿನಂತಿ', body: 'ವಿದ್ಯಾರ್ಥಿ: Test Student'
    });
    assert.equal(await authorizedPushDetails(leaveAlert, otherCoordinator), null);
    const visitAlert = await Notification.findOne({ recipient: parent._id, kind: 'visit' }).lean();
    assert.equal(formatPushPreview(await authorizedPushDetails(visitAlert, parent), 'hi').title, 'मुलाक़ात का अनुरोध स्वीकृत');
    const parentInbox = (await call(parent)).data;
    assert.equal(parentInbox.unreadCount, 1);
    assert.equal(parentInbox.items[0].url, '/parent-dashboard?tab=requests&requestId=VISIT-2026-0001');
    const noticeId = parentInbox.items[0].id;
    await call(admin, '/read', 'PATCH', { id: noticeId });
    assert.equal((await call(parent)).data.unreadCount, 1);
    await call(parent, '/read', 'PATCH', { id: noticeId });
    assert.equal((await call(parent)).data.unreadCount, 0);

    await notifyNote({ _id: student }, noteRow, 'added', admin._id);
    assert.equal((await call(parent)).data.items.length, 1);
    assert.equal((await call(teacher)).data.items.some(item => item.title.includes('note')), false);
    assert.equal((await call(coordinator)).data.items.filter(item => item.title.includes('note')).length, 1);
    assert.equal((await call(office)).data.items.some(item => item.title.includes('note')), false);
    await Student.collection.updateOne({ _id: student }, { $set: { 'notes.0.visibility': 'all' } });
    await notifyNote({ _id: student }, { ...noteRow, updatedAt: new Date() }, 'updated', admin._id);
    const visibleNote = (await call(parent)).data.items.find(item => item.title === 'Student note updated');
    assert.equal(visibleNote.url, '/parent-dashboard?tab=notes&studentId=' + student);
    assert.doesNotMatch(JSON.stringify(visibleNote), /Private note fixture/);
    const noteAlert = await Notification.findById(visibleNote.id).lean();
    assert.deepEqual(formatPushPreview(await authorizedPushDetails(noteAlert, parent), 'en'), {
      id: visibleNote.id, title: 'Student note updated', body: 'Student: Test Student'
    });
    await Student.collection.updateOne({ _id: student }, { $set: { 'notes.0.visibility': 'staff' } });
    assert.equal((await call(parent)).data.items.some(item => item.id === visibleNote.id), false);
    assert.equal(await authorizedPushDetails(noteAlert, parent), null);
    await SubDepartment.collection.updateOne({ _id: branch }, { $set: { coordinator: otherCoordinator._id } });
    assert.equal((await call(coordinator)).data.items.length, 0);

    assert.ok((await call(teacher)).data.items.some(item => item.title === 'Student note updated'));
    const teacherNotice = await Notification.findOne({ recipient: teacher._id, kind: 'leave' }).lean();
    assert.ok(await authorizedPushDetails(teacherNotice, teacher));
    await Teacher.collection.updateOne({ user: teacher._id }, { $set: { 'studentAudience.assignedStudents': [] } });
    assert.deepEqual((await call(teacher)).data.items, []);
    assert.equal(await authorizedPushDetails(teacherNotice, teacher), null);

    const keys = { p256dh: Buffer.alloc(65).toString('base64url'), auth: Buffer.alloc(16).toString('base64url') };
    const endpoint = 'https://fcm.googleapis.com/fcm/send/sample';
    const officeEndpoint = 'https://fcm.googleapis.com/fcm/send/office';
    assert.equal((await call(office, '/subscription', 'PUT', { endpoint: officeEndpoint, keys })).status, 200);
    assert.equal((await call(office, '/read', 'PATCH', { all: true })).status, 200);
    assert.equal((await call(office, '/subscription', 'DELETE', { endpoint: officeEndpoint })).status, 200);
    assert.equal((await call(admin, '/subscription', 'PUT', { endpoint, keys })).status, 200);
    const send = mock.method(webPush, 'sendNotification', async () => ({ statusCode: 201 }));
    assert.equal((await call(principal, '/test', 'POST', { endpoint })).status, 404);
    assert.equal((await call(admin, '/test', 'POST', { endpoint: 'https://127.0.0.1/private' })).status, 400);
    assert.equal((await call(admin, '/test', 'POST', { endpoint })).status, 200);
    assert.equal((await call(admin, '/test', 'POST', { endpoint })).status, 429);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(send.mock.calls[0].arguments[0].endpoint, endpoint);
    assert.deepEqual(JSON.parse(send.mock.calls[0].arguments[1]), { test: true });
    const kannadaEndpoint = 'https://fcm.googleapis.com/fcm/send/kannada';
    assert.equal((await call(office, '/subscription', 'PUT', { endpoint: kannadaEndpoint, keys, language: 'kn' })).status, 200);
    assert.equal((await call(office, '/subscription', 'PUT', { endpoint: kannadaEndpoint, keys })).status, 200);
    assert.equal((await PushSubscription.findOne({ endpoint: kannadaEndpoint })).language, 'kn');
    assert.equal((await call(office, '/test', 'POST', { endpoint: kannadaEndpoint })).status, 200);
    assert.deepEqual(JSON.parse(send.mock.calls[1].arguments[1]), {
      test: true, title: 'ಶ್ರೀ ಶ್ರೀ ಗುರುಕುಲ', body: 'ಇದು ಗುರುಕುಲದ ಪರೀಕ್ಷಾ ಅಧಿಸೂಚನೆ.'
    });
    await call(office, '/subscription', 'DELETE', { endpoint: kannadaEndpoint });
    assert.equal((await call(principal, '/subscription', 'PUT', {
      endpoint, keys: { ...keys, auth: Buffer.alloc(16, 1).toString('base64url') }
    })).status, 409);
    await call(parent, '/subscription', 'DELETE', { endpoint });
    assert.equal(await PushSubscription.countDocuments({ user: admin._id }), 1);
    await call(admin, '/subscription', 'DELETE', { endpoint });
    assert.equal(await PushSubscription.countDocuments(), 0);
    assert.equal((await call(admin, '/subscription', 'PUT', { endpoint: 'https://127.0.0.1/private', keys })).status, 400);
    assert.equal(isPushEndpoint('https://web.push.apple.com/some-device'), true);
    assert.equal(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/sample'), true);
  } finally {
    delete process.env.WEB_PUSH_PUBLIC_KEY;
    delete process.env.WEB_PUSH_PRIVATE_KEY;
    delete process.env.WEB_PUSH_CONTACT;
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
});
