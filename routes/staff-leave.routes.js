import express from 'express';
import mongoose from 'mongoose';
import Student from '../models/Student.js';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import { auth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { LEAVE_CREATORS, staffStudentScope } from '../utils/leaveAccess.js';
import { buildIndiaDateTime } from '../utils/indiaTime.js';
import { parseVisitDetails } from '../utils/visitDetails.js';
import { newRequestId, RequestScheduleError, saveScheduledRequest } from '../utils/studentRequestSchedule.js';
import { notifyRequest } from '../utils/notifications.js';

const router = express.Router();
router.use(auth, permit(...LEAVE_CREATORS));
export const staffVisitRouter = express.Router();
staffVisitRouter.use(auth, permit(...LEAVE_CREATORS));

const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const validTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

staffVisitRouter.post('/', async (req, res) => {
  try {
    const { studentId, visitType, preferredDate, startTime, endTime, purpose, emergencyContact, numberOfVisitors } = req.body;
    let details = {};
    if (req.body.meetingTargets !== undefined) {
      try { details = parseVisitDetails(req.body); } catch (error) { return res.status(400).json({ success: false, message: error.message }); }
    }
    if (!mongoose.isObjectIdOrHexString(studentId)) return res.status(400).json({ success: false, message: 'Select a student' });
    const student = await Student.findOne({ _id: studentId, isActive: true, status: 'active', ...await staffStudentScope(req.user) });
    if (!student) return res.status(403).json({ success: false, message: 'Student is unavailable or outside your assigned branches' });
    if (!validDate(preferredDate) || (req.body.meetingTargets === undefined && (!validTime(startTime) || !validTime(endTime) || endTime <= startTime ||
        buildIndiaDateTime(preferredDate, startTime) < new Date()))) {
      return res.status(400).json({ success: false, message: 'Enter a future visit date and a valid start and end time (IST)' });
    }
    if (buildIndiaDateTime(preferredDate, '23:59') < new Date()) return res.status(400).json({ success: false, message: 'Visit date cannot be in the past' });
    const { name, phone } = emergencyContact || {};
    if (typeof name !== 'string' || !name.trim() || name.length > 150 || typeof phone !== 'string' || !phone.trim() || phone.length > 60 ||
        !Number.isInteger(numberOfVisitors) || numberOfVisitors < 1 || numberOfVisitors > 5) {
      return res.status(400).json({ success: false, message: 'Enter a guardian name, phone and visitor count (1 to 5)' });
    }
    const visitRequest = await saveScheduledRequest(new VisitRequest({
      requestId: newRequestId('visit'),
      student: student._id, requestedBy: req.user.id, onBehalfOfParent: true,
      parentContact: { name: name.trim(), phone: phone.trim(), email: student.guardianEmail },
      visitType, preferredDate: new Date(preferredDate), preferredStartTime: startTime, preferredEndTime: endTime,
      purpose, numberOfVisitors, visitors: [{ name: name.trim(), phone: phone.trim(), relationship: 'guardian' }], ...details
    }), 'visit');
    await notifyRequest(visitRequest, 'visit', 'submitted', req.user.id);
    res.status(201).json({ success: true, visitRequest });
  } catch (error) {
    if (error instanceof RequestScheduleError) return res.status(error.status).json({ success: false, message: error.message });
    res.status(error.name === 'ValidationError' ? 400 : 500).json({ success: false, message: error.name === 'ValidationError' ? error.message : 'Unable to create visit request' });
  }
});

router.get('/students', async (req, res) => {
  try {
    const scope = await staffStudentScope(req.user);
    const search = String(req.query.search || '').trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const query = { ...scope, isActive: true, status: 'active' };
    if (search) query.$or = ['fullName', 'admissionNo'].map(field => ({ [field]: { $regex: search, $options: 'i' } }));
    const students = await Student.find(query).select('fullName admissionNo fatherName motherName guardianPhone guardianEmail department')
      .populate('department', 'name').sort({ fullName: 1 }).limit(30);
    res.json({ success: true, students });
  } catch (error) { res.status(500).json({ success: false, message: 'Unable to load students' }); }
});

router.post('/', async (req, res) => {
  try {
    const { studentId, leaveType, startDate, endDate, startTime, endTime, reason, emergencyContact } = req.body;
    if (!mongoose.isObjectIdOrHexString(studentId)) return res.status(400).json({ success: false, message: 'Select a student' });
    const student = await Student.findOne({ _id: studentId, isActive: true, status: 'active', ...await staffStudentScope(req.user) });
    if (!student) return res.status(403).json({ success: false, message: 'Student is unavailable or outside your assigned branches' });
    if (!validDate(startDate) || !validDate(endDate) || !validTime(startTime) || !validTime(endTime)) return res.status(400).json({ success: false, message: 'Enter valid leave dates and times (India time)' });
    const start = buildIndiaDateTime(startDate, startTime);
    const end = buildIndiaDateTime(endDate, endTime);
    if (start < new Date() || end <= start) return res.status(400).json({ success: false, message: 'Departure must be in the future and return must be after departure' });
    if (typeof emergencyContact?.name !== 'string' || !emergencyContact.name.trim() || emergencyContact.name.length > 150 ||
        typeof emergencyContact?.phone !== 'string' || !emergencyContact.phone.trim() || emergencyContact.phone.length > 60) {
      return res.status(400).json({ success: false, message: 'Enter a parent/guardian name (up to 150 characters) and phone (up to 60 characters)' });
    }
    const request = await saveScheduledRequest(new LeaveRequest({
      requestId: newRequestId('leave'),
      student: student._id, requestedBy: req.user.id, onBehalfOfParent: true,
      parentContact: { name: emergencyContact.name.trim(), phone: emergencyContact.phone.trim(), email: student.guardianEmail },
      leaveType, startDate: new Date(startDate), endDate: new Date(endDate),
      isFullDay: true, startTime, endTime, reason,
      emergencyContact: { name: emergencyContact.name, phone: emergencyContact.phone, relationship: emergencyContact.relationship },
      status: 'pending'
    }), 'leave');
    await notifyRequest(request, 'leave', 'submitted', req.user.id);
    res.status(201).json({ success: true, leaveRequest: request });
  } catch (error) {
    if (error instanceof RequestScheduleError) return res.status(error.status).json({ success: false, message: error.message });
    res.status(error.name === 'ValidationError' ? 400 : 500).json({ success: false, message: error.name === 'ValidationError' ? error.message : 'Unable to create leave request' });
  }
});

export default router;
