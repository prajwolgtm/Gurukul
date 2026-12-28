import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Student from '../models/Student.js';
import { buildIndiaDateTime } from './indiaTime.js';

const dayMs = 86400000;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
export const newRequestId = kind => kind.toUpperCase() + '-' + new Date().getFullYear() + '-' + randomUUID();
const activeStatuses = ['pending', 'approved'];

export function requestCompleted(request, kind) {
  const pass = request.qrPass;
  if (kind === 'leave') return Boolean(pass?.childReturnTime);
  return Boolean(pass?.exitTime && (!pass.childOutTime || pass.childReturnTime));
}

function scheduleWindow(request, kind) {
  const fullDay = kind === 'leave' && request.isFullDay !== false;
  const fromDay = kind === 'leave' ? request.startDate : request.approvedDate || request.preferredDate;
  const toDay = kind === 'leave' ? request.endDate : fromDay;
  const startTime = kind === 'leave' ? request.startTime : request.approvedStartTime || request.preferredStartTime;
  const endTime = kind === 'leave' ? request.endTime : request.approvedEndTime || request.preferredEndTime;
  const hasTime = fullDay ? Boolean(startTime && endTime) : kind === 'leave' || Boolean(startTime || endTime);
  if (hasTime && (!timePattern.test(startTime || '') || !timePattern.test(endTime || ''))) return null;
  const start = buildIndiaDateTime(fromDay, hasTime ? startTime : '00:00');
  const end = buildIndiaDateTime(toDay, hasTime ? endTime : '00:00');
  if (!start || !end) return null;
  const endAt = end.getTime() + (hasTime ? 0 : dayMs);
  return start.getTime() < endAt ? [start.getTime(), endAt] : null;
}

export class RequestScheduleError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

async function checkSchedule(request, kind, student, session) {
  const proposed = scheduleWindow(request, kind);
  if (!proposed) throw new RequestScheduleError('Select valid request dates and times.', 400);

  const concurrent = [];
  for (const [type, Model] of [['leave', LeaveRequest], ['visit', VisitRequest]]) {
    const others = await Model.find({
      student,
      _id: { $ne: request._id },
      $or: [{ status: { $in: activeStatuses }, isActive: { $ne: false } },
        { 'qrPass.childOutTime': { $ne: null }, 'qrPass.childReturnTime': null }]
    }).session(session).lean();
    concurrent.push(...others.map(item => ({ type, item })));
  }
  for (const { type, item } of concurrent) {
    if (requestCompleted(item, type)) continue;
    const window = scheduleWindow(item, type);
    const pass = item.qrPass;
    if (pass?.childOutTime && !pass.childReturnTime) {
      const expected = pass.expectedDropAt?.getTime() || window?.[1];
      if (proposed[1] > pass.childOutTime.getTime() && (!expected || expected <= Date.now() || proposed[0] < expected)) {
        throw new RequestScheduleError('The student is already out on leave or a visit during this time.');
      }
    }
    if (window && proposed[0] < window[1] && window[0] < proposed[1]) {
      throw new RequestScheduleError('This student already has a leave or visit request during the selected time.');
    }
  }
}

export async function saveScheduledRequest(request, kind, previous) {
  const student = request.student?._id || request.student;
  if (!student && !scheduleWindow(request, kind)) throw new RequestScheduleError('Select valid request dates and times.', 400);
  const changes = previous ? request.getChanges() : null;
  const source = previous ? null : request.toObject();
  const Model = kind === 'leave' ? LeaveRequest : VisitRequest;

  return mongoose.connection.transaction(async session => {
    // Serializes reservations for the same student across both request collections.
    if (student) {
      const lock = await Student.updateOne({ _id: student }, { $inc: { requestScheduleRevision: 1 } }, { session, timestamps: false });
      if (!lock.matchedCount) throw new RequestScheduleError('Student not found.', 404);
      if (activeStatuses.includes(request.status)) await checkSchedule(request, kind, student, session);
    }
    if (!previous) return new Model(source).save({ session });
    const saved = await Model.findOneAndUpdate({
      _id: request._id, status: previous.status, updatedAt: previous.updatedAt,
      'qrPass.entryTime': null, 'qrPass.childOutTime': null, 'qrPass.exitTime': null
    }, changes, { session, new: true, runValidators: true });
    if (!saved) throw new RequestScheduleError('This request already changed or gate processing has started. Refresh and try again.');
    return saved;
  });
}

export async function saveStudentGateMovement(request) {
  const student = request.student?._id || request.student;
  if (!student) return request.save();
  const changes = request.getChanges();
  return mongoose.connection.transaction(async session => {
    await Student.updateOne({ _id: student }, { $inc: { requestScheduleRevision: 1 } }, { session, timestamps: false });
    const outside = {
      student, _id: { $ne: request._id },
      'qrPass.childOutTime': { $ne: null }, 'qrPass.childReturnTime': null
    };
    if (await LeaveRequest.exists(outside).session(session) || await VisitRequest.exists(outside).session(session)) {
      throw new RequestScheduleError('The student is already outside Gurukul. Wait until their return is recorded.');
    }
    const saved = await request.constructor.updateOne({ _id: request._id, ...request.$where }, changes, { session, runValidators: true });
    if (!saved.matchedCount) throw new RequestScheduleError('The gate record changed. Scan again to check the current status.');
  });
}
