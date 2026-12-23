import express from 'express';
import mongoose from 'mongoose';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Student from '../models/Student.js';
import { auth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import { parentLeaveScope, staffStudentScope, requestParentContact } from '../utils/leaveAccess.js';
import { buildIndiaDateTime } from '../utils/indiaTime.js';

const router = express.Router();
const roles = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.SECURITY, ROLES.CARETAKER, ROLES.PARENT];
const dateKey = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

router.get('/', auth, permit(...roles), async (req, res) => {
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
      filters.push({ $or: ['createdAt','reviewDate','qrPass.entryTime','qrPass.exitTime','qrPass.childOutTime','qrPass.childReturnTime'].map(field => ({ [field]: { $gte: start, $lt: end } })) });
    }
    const query = { $and: filters };
    const load = Model => Model.find(query).select('-qrPass.qrCode -qrPass.qrData -qrPass.passToken -qrPass.childExitPass -qrPass.childReturnPass')
      .populate('student','fullName admissionNo').populate('requestedBy reviewedBy gateActors.entry gateActors.exit','fullName role')
      .populate(Model === LeaveRequest ? 'gateActors.childReturn qrPass.childExitApprovedBy' : 'requestedBy', 'fullName role')
      .sort({ createdAt: -1 }).lean();
    const [leaves, visits] = await Promise.all([load(LeaveRequest), load(VisitRequest)]);
    const records = [...leaves.map(r => ({ ...r, type: 'leave' })), ...visits.map(r => ({ ...r, type: 'visit' }))].map(r => ({
      id: r._id, type: r.type, requestId: r.requestId, student: r.student, parent: requestParentContact(r), requestedBy: r.requestedBy,
      reviewedBy: r.reviewedBy, requestedAt: r.createdAt, reviewedAt: r.reviewDate, status: r.status,
      purpose: r.reason || r.purpose, meetingTargets: r.meetingTargets, visitors: r.visitors, vehicleDetails: r.vehicleDetails,
      visitReason: r.visitReason, numberOfVisitors: r.numberOfVisitors,
      wantsShortOuting: r.wantsShortOuting, preferredDate: r.preferredDate || r.startDate, preferredEndDate: r.preferredEndDate || r.endDate,
      approvedDate: r.approvedDate, approvedStartTime: r.approvedStartTime, approvedEndTime: r.approvedEndTime,
      reviewComments: r.reviewComments, gateActors: r.gateActors, childExitApprovedBy: r.qrPass?.childExitApprovedBy,
      entryTime: r.qrPass?.entryTime, exitTime: r.qrPass?.exitTime, childOutTime: r.qrPass?.childOutTime,
      childReturnTime: r.qrPass?.childReturnTime, childExitApprovedAt: r.qrPass?.childExitApprovedAt,
      expectedDropAt: r.qrPass?.expectedDropAt, lateMinutes: r.qrPass?.childReturnLateByMinutes
    })).sort((a,b) => new Date(b.requestedAt) - new Date(a.requestedAt));
    const lastVisit = visits.filter(v => v.qrPass?.entryTime).sort((a,b) => new Date(b.qrPass.entryTime)-new Date(a.qrPass.entryTime))[0]?.qrPass?.entryTime || null;
    res.json({ success: true, data: records.slice((page-1)*25,page*25), total: records.length, page, lastVisit });
  } catch (error) { res.status(500).json({ success: false, message: 'Unable to load gate history' }); }
});
export default router;
