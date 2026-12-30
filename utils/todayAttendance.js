import AttendanceSession from '../models/AttendanceSession.js';
import DailyAttendance from '../models/DailyAttendance.js';
import LeaveRequest from '../models/LeaveRequest.js';
import Student from '../models/Student.js';
import { buildIndiaDateTime } from './indiaTime.js';
import { ROLES } from './roles.js';

const dayLength = 24 * 60 * 60 * 1000;
export const WELLNESS_ROLES = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR];
const activeStudent = { status: 'active', isActive: true };
const validAttendance = { isActive: { $ne: false } };

export function attendanceDay(now = new Date()) {
  const start = buildIndiaDateTime(now, '00:00');
  return {
    date: new Date(start.getTime() + dayLength).toISOString().slice(0, 10),
    start, end: new Date(start.getTime() + dayLength)
  };
}

const maxDate = dates => dates.filter(Boolean).reduce((latest, date) => !latest || date > latest ? date : latest, null);

export function lastLegacySickMark(row) {
  return maxDate(Object.values(row.sessions || {})
    .filter(session => session.status === 'Sick')
    .map(session => session.timeMarked || row.attendanceDate));
}

export function isUnresolvedSick(student, mark) {
  return Boolean(mark && (!student.attendanceWellness?.resolvedSickMark || mark > student.attendanceWellness.resolvedSickMark));
}

export async function loadStudentWellness(student, now = new Date()) {
  const { start, end } = attendanceDay(now);
  const [saved, today] = await Promise.all([
    DailyAttendance.findOne({ student: student._id, ...validAttendance, lastSickMarkedAt: { $exists: true } })
      .select('lastSickMarkedAt').sort({ lastSickMarkedAt: -1 }).lean(),
    DailyAttendance.find({ student: student._id, ...validAttendance, attendanceDate: { $gte: start, $lt: end } })
      .select('attendanceDate sessions').lean()
  ]);
  const lastSickMarkedAt = maxDate([saved?.lastSickMarkedAt, ...today.map(lastLegacySickMark)]);
  return {
    isSick: isUnresolvedSick(student, lastSickMarkedAt),
    lastSickMarkedAt,
    markedWellAt: student.attendanceWellness?.markedWellAt || null
  };
}

export async function loadTodayAttendance(now = new Date(), studentIds = null) {
  const { date, start, end } = attendanceDay(now);
  const studentScope = studentIds ? { _id: { $in: studentIds } } : {};
  const recordScope = studentIds ? { student: { $in: studentIds } } : {};
  const [students, today, priorSick, approved, sessions] = await Promise.all([
    Student.find({ ...activeStudent, ...studentScope }).select('fullName admissionNo attendanceWellness').sort({ fullName: 1, _id: 1 }).lean(),
    DailyAttendance.find({ ...validAttendance, ...recordScope, attendanceDate: { $gte: start, $lt: end } })
      .select('student attendanceDate sessions lastSickMarkedAt').lean(),
    DailyAttendance.aggregate([
      { $match: { ...validAttendance, ...recordScope, lastSickMarkedAt: { $exists: true } } },
      { $group: { _id: '$student', lastSickMarkedAt: { $max: '$lastSickMarkedAt' } } }
    ]),
    LeaveRequest.find({ ...recordScope, status: 'approved', startDate: { $lt: end }, endDate: { $gte: start } })
      .select('student startDate endDate').lean(),
    AttendanceSession.getInOrder().select('sessionKey').lean()
  ]);
  const sickByStudent = new Map(priorSick.map(row => [String(row._id), row.lastSickMarkedAt]));
  const leaveByStudent = new Map(approved.map(row => [String(row.student), row]));
  const sessionsByStudent = new Map();
  for (const row of today) {
    const id = String(row.student);
    const sessions = Object.entries(row.sessions || {}).map(([key, session]) => ({ key, status: session.status }));
    sessionsByStudent.set(id, [...(sessionsByStudent.get(id) || []), ...sessions]);
    sickByStudent.set(id, maxDate([sickByStudent.get(id), row.lastSickMarkedAt, lastLegacySickMark(row)]));
  }
  const lists = { leave: [], sick: [], absent: [] };
  for (const student of students) {
    const id = String(student._id);
    const identity = { id, name: student.fullName, admissionNo: student.admissionNo };
    const sessions = sessionsByStudent.get(id) || [];
    const leave = leaveByStudent.get(id);
    const leaveSessions = sessions.filter(session => session.status === 'Leave').map(session => session.key);
    const absentSessions = sessions.filter(session => session.status === 'Absent').map(session => session.key);
    const sickMark = sickByStudent.get(id);
    if (leave || leaveSessions.length) lists.leave.push({
      ...identity, sessions: leaveSessions, approvedLeave: leave ? { start: leave.startDate, end: leave.endDate } : null
    });
    if (isUnresolvedSick(student, sickMark)) lists.sick.push({ ...identity, markedSickAt: sickMark });
    if (absentSessions.length) lists.absent.push({ ...identity, sessions: absentSessions });
  }
  return { date, hasAttendance: today.length > 0, lists, sessionOrder: sessions.map(session => session.sessionKey) };
}
