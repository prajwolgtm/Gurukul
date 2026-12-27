import express from 'express';
import mongoose from 'mongoose';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Student from '../models/Student.js';
import User from '../models/User.js';
import { auth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import { parentLeaveScope, staffStudentScope, requestParentContact } from '../utils/leaveAccess.js';
import { buildIndiaDateTime } from '../utils/indiaTime.js';

const router = express.Router();
const gateStaff = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.SECURITY, ROLES.CARETAKER, ROLES.OFFICE_STAFF];
const dateKey = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

router.get('/register', auth, permit(...gateStaff), async (req, res) => {
  try {
    const date = req.query.date ?? dateKey(new Date());
    const all = date === 'all';
    if (!all && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      return res.status(400).json({ success: false, message: 'Choose a valid register date.' });
    }
    const start = all ? null : buildIndiaDateTime(date, '00:00');
    if (!all && (!start || dateKey(start) !== date)) {
      return res.status(400).json({ success: false, message: 'Choose a valid register date.' });
    }
    const stamp = all ? { $type: 'date' } : { $gte: start, $lt: new Date(start.getTime() + 86400000) };
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const scope = req.user.role === ROLES.COORDINATOR
      ? { student: { $in: await Student.distinct('_id', await staffStudentScope(req.user)) } } : {};
    const events = type => {
      const visit = type === 'visit';
      const definitions = [
        ['parent_entry', 'entryTime', '$gateActors.entry', visit ? 'checkInTime' : null],
        [visit ? 'parent_exit' : 'together_exit', 'exitTime', '$gateActors.exit', visit ? 'checkOutTime' : 'qrPass.childOutTime'],
        ...(visit ? [['together_exit', 'childOutTime',
          { $ifNull: ['$gateActors.childOut', { $cond: ['$qrPass.exitTime', null, '$gateActors.exit'] }] }]] : []),
        ['student_return', 'childReturnTime', '$gateActors.childReturn'],
        ...(!visit ? [
          ['return_blocked', 'blockedReturnAt', '$qrPass.blockedReturnBy'],
          ['return_authorized', 'returnOverrideAt', '$qrPass.returnOverrideBy']
        ] : [])
      ];
      return [
        { $match: { ...scope, $or: definitions.flatMap(([, key, , fallback]) =>
          (fallback ? ['qrPass.' + key, fallback] : ['qrPass.' + key]).map(field => ({ [field]: stamp }))) } },
        { $project: {
          requestId: 1, student: 1, requestedBy: 1, onBehalfOfParent: 1, 'parentContact.name': 1,
          requestType: { $literal: type }, blockedReturnAt: '$qrPass.blockedReturnAt',
          lateMinutes: '$qrPass.childReturnLateByMinutes',
          event: definitions.map(([kind, key, actor, fallback]) => ({
            kind, at: fallback ? { $ifNull: ['$qrPass.' + key, '$' + fallback] } : '$qrPass.' + key, actor
          }))
        } },
        { $unwind: '$event' },
        { $match: { 'event.at': stamp } }
      ];
    };
    const [result] = await LeaveRequest.aggregate([
      ...events('leave'),
      { $unionWith: { coll: VisitRequest.collection.name, pipeline: events('visit') } },
      { $sort: { 'event.at': -1, _id: -1, 'event.kind': 1 } },
      { $facet: { rows: [{ $skip: (page - 1) * 25 }, { $limit: 25 }], count: [{ $count: 'total' }] } }
    ]);
    const rows = result?.rows || [];
    await Promise.all([
      Student.populate(rows, { path: 'student', model: Student, select: 'fullName admissionNo' }),
      User.populate(rows, { path: 'requestedBy', model: User, select: 'fullName' }),
      User.populate(rows, { path: 'event.actor', model: User, select: 'fullName' })
    ]);
    const data = rows.map(row => ({
      id: String(row._id) + ':' + row.event.kind, requestId: row.requestId, requestType: row.requestType,
      student: row.student, parent: requestParentContact(row)?.name, at: row.event.at, kind: row.event.kind,
      actor: row.event.actor?.fullName, lateMinutes: row.event.kind === 'student_return' ? row.lateMinutes : undefined,
      redAlert: ['return_blocked', 'return_authorized'].includes(row.event.kind) ||
        (row.event.kind === 'student_return' && Boolean(row.blockedReturnAt))
    }));
    res.json({ success: true, data, total: result?.count?.[0]?.total || 0, page, date });
  } catch {
    res.status(500).json({ success: false, message: 'Unable to load the gate register.' });
  }
});

router.get('/', auth, permit(...gateStaff, ROLES.PARENT), async (req, res) => {
  try {
    const { period = 'all', studentId, from, to } = req.query;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const scope = req.user.role === ROLES.PARENT ? await parentLeaveScope(req.user, true) :
      req.user.role === ROLES.COORDINATOR ? { student: { $in: (await Student.find(await staffStudentScope(req.user)).select('_id')).map(s => s._id) } } : {};
    if (studentId && !mongoose.isObjectIdOrHexString(studentId)) return res.status(400).json({ success: false, message: 'Invalid student' });
    const filters = [scope];
    if (studentId) filters.push({ student: studentId });
    const now = new Date();
    const today = dateKey(now);
    let start, end;
    if (period === 'custom') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) return res.status(400).json({ success: false, message: 'Select a valid date range' });
      start = buildIndiaDateTime(from, '00:00'); end = buildIndiaDateTime(to, '23:59');
    } else if (period !== 'all') {
      if (!['day','week','year'].includes(period)) return res.status(400).json({ success: false, message: 'Invalid period' });
      start = buildIndiaDateTime(period === 'year' ? today.slice(0,4) + '-01-01' : period === 'week' ? dateKey(new Date(now.getTime() - 6*86400000)) : today, '00:00');
      end = buildIndiaDateTime(today, '23:59');
    }
    if (start && end) {
      end = new Date(end.getTime() + 60000);
      filters.push({ $or: ['createdAt','reviewDate','qrPass.entryTime','qrPass.exitTime','qrPass.childOutTime','qrPass.childReturnTime',
        'qrPass.blockedReturnAt','qrPass.returnOverrideAt'].map(field => ({ [field]: { $gte: start, $lt: end } })) });
    }
    const query = { $and: filters };
    const load = Model => Model.find(query).select('-qrPass.qrCode -qrPass.qrData -qrPass.passToken -qrPass.childExitPass -qrPass.childReturnPass')
      .populate('student','fullName admissionNo').populate('requestedBy reviewedBy gateActors.entry gateActors.exit','fullName role')
      .populate('gateActors.childReturn qrPass.childExitApprovedBy', 'fullName role')
      .sort({ createdAt: -1 }).lean();
    const [leaves, visits] = await Promise.all([load(LeaveRequest), load(VisitRequest)]);
    const records = [...leaves.map(r => ({ ...r, type: 'leave' })), ...visits.map(r => ({ ...r, type: 'visit' }))].map(r => ({
      id: r._id, type: r.type, requestId: r.requestId, student: r.student, parent: requestParentContact(r), requestedBy: r.requestedBy,
      reviewedBy: r.reviewedBy, requestedAt: r.createdAt, reviewedAt: r.reviewDate, status: r.status,
      purpose: r.reason || r.purpose, meetingTargets: r.meetingTargets, visitors: r.visitors, vehicleDetails: r.vehicleDetails,
      visitReason: r.visitReason, numberOfVisitors: r.numberOfVisitors,
      wantsShortOuting: r.wantsShortOuting, preferredDate: r.preferredDate || r.startDate, preferredEndDate: r.type === 'leave' ? r.endDate : undefined,
      approvedDate: r.approvedDate, approvedStartTime: r.approvedStartTime, approvedEndTime: r.approvedEndTime,
      reviewComments: r.reviewComments, gateActors: r.gateActors, childExitApprovedBy: r.qrPass?.childExitApprovedBy,
      entryTime: r.qrPass?.entryTime, exitTime: r.qrPass?.exitTime, childOutTime: r.qrPass?.childOutTime,
      childReturnTime: r.qrPass?.childReturnTime, childExitApprovedAt: r.qrPass?.childExitApprovedAt,
      expectedDropAt: r.qrPass?.expectedDropAt, lateMinutes: r.qrPass?.childReturnLateByMinutes,
      blockedReturnAt: r.qrPass?.blockedReturnAt, returnOverrideAt: r.qrPass?.returnOverrideAt
    })).sort((a,b) => new Date(b.requestedAt) - new Date(a.requestedAt));
    const lastVisit = visits.filter(v => v.qrPass?.entryTime).sort((a,b) => new Date(b.qrPass.entryTime)-new Date(a.qrPass.entryTime))[0]?.qrPass?.entryTime || null;
    res.json({ success: true, data: records.slice((page-1)*25,page*25), total: records.length, page, lastVisit });
  } catch (error) { res.status(500).json({ success: false, message: 'Unable to load gate history' }); }
});
export default router;
