import mongoose from 'mongoose';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Student from '../models/Student.js';
import SubDepartment from '../models/SubDepartment.js';
import User from '../models/User.js';
import Teacher from '../models/Teacher.js';
import { teacherStudentIds } from './teacherStudentScope.js';
import { ROLES } from './roles.js';

const managers = [ROLES.ADMIN, ROLES.PRINCIPAL];
export const NOTIFICATION_ROLES = [...managers, ROLES.COORDINATOR, ROLES.PARENT, ROLES.OFFICE_STAFF, ROLES.TEACHER];
const sameId = (left, right) => left && right && String(left._id || left) === String(right._id || right);

const parentIsLinked = (student, user) => {
  if (!student) return false;
  if (student.linkedStudent) return sameId(student.linkedStudent, user._id || user.id);
  const email = user.email?.trim().toLowerCase();
  return Boolean(email && student.guardianEmail?.trim().toLowerCase() === email && student.email?.trim().toLowerCase() !== email);
};

async function loadContext(notification) {
  if (notification.kind === 'note') {
    const student = await Student.findOne({ _id: notification.studentId, 'notes._id': notification.subjectId })
      .select('fullName linkedStudent guardianEmail email subDepartments notes.$').lean();
    const note = student?.notes?.[0];
    return note ? { student, note } : null;
  }
  const Model = notification.kind === 'leave' ? LeaveRequest : VisitRequest;
  const request = await Model.findById(notification.subjectId)
    .select('requestId student requestedBy onBehalfOfParent personToMeet qrPass.childReturnLateByMinutes').lean();
  if (!request) return null;
  const student = request.student && await Student.findById(request.student)
    .select('fullName linkedStudent guardianEmail email subDepartments').lean();
  return { student, request };
}

export async function canReceiveNotification(notification, user, context, branches, roster) {
  const subject = context === undefined ? await loadContext(notification) : context;
  if (!subject || user.isActive === false || ['suspended', 'rejected'].includes(user.accountStatus)) return false;
  if (managers.includes(user.role)) return true;
  if (user.role === ROLES.OFFICE_STAFF) return notification.kind !== 'note';
  const { student, note, request } = subject;
  if (user.role === ROLES.COORDINATOR) {
    if (notification.kind === 'visit' && sameId(request?.personToMeet, user._id || user.id)) return true;
    if (!student?.subDepartments?.length) return false;
    if (branches) return student.subDepartments.some(branch => branches.has(String(branch)));
    return Boolean(await SubDepartment.exists({ _id: { $in: student.subDepartments }, coordinator: user._id || user.id }));
  }
  if (user.role === ROLES.TEACHER) {
    if (!student || note?.visibility === 'management') return false;
    if (roster) return roster.has(String(student._id));
    return Boolean(await Teacher.exists({ user: user._id || user.id, 'studentAudience.assignedStudents': student._id }));
  }
  if (user.role !== ROLES.PARENT) return false;
  if (note) return note.visibility === 'all' && parentIsLinked(student, user);
  if (notification.action.startsWith('gate_')) return false;
  return notification.action !== 'submitted' && (
    (!request.onBehalfOfParent && sameId(request.requestedBy, user._id || user.id)) || parentIsLinked(student, user)
  );
}

export async function notificationRecipients(notification, actorId) {
  const context = await loadContext(notification);
  if (!context) return [];
  const { student, request } = context;
  const branches = student?.subDepartments?.length
    ? await SubDepartment.find({ _id: { $in: student.subDepartments } }).select('coordinator').lean() : [];
  const coordinatorIds = branches.flatMap(branch => branch.coordinator ? [branch.coordinator] : []);
  const parentIds = [student?.linkedStudent, request?.onBehalfOfParent ? null : request?.requestedBy].filter(Boolean);
  const email = !student?.linkedStudent ? student?.guardianEmail?.trim().toLowerCase() : null;
  const teachers = student
    ? await Teacher.find({ 'studentAudience.assignedStudents': student._id }).distinct('user') : [];
  const roster = student ? new Set([String(student._id)]) : new Set();
  const candidates = await User.find({ isActive: { $ne: false }, $or: [
    { role: { $in: notification.kind === 'note' ? managers : [...managers, ROLES.OFFICE_STAFF] } },
    { role: ROLES.COORDINATOR, _id: { $in: [
      ...coordinatorIds, ...(notification.kind === 'visit' && request?.personToMeet ? [request.personToMeet] : [])
    ] } },
    { role: ROLES.PARENT, _id: { $in: parentIds } },
    { role: ROLES.TEACHER, _id: { $in: teachers } },
    ...(email ? [{ role: ROLES.PARENT, email }] : [])
  ] }).select('role email isActive accountStatus').lean();
  const assigned = new Set(coordinatorIds.map(String));
  const results = await Promise.all(candidates.map(async user => {
    if (sameId(user, actorId)) return null;
    const coordinatorBranches = user.role === ROLES.COORDINATOR && assigned.has(String(user._id))
      ? new Set(student.subDepartments.map(String)) : undefined;
    return await canReceiveNotification(notification, user, context, coordinatorBranches, roster) ? user._id : null;
  }));
  return results.filter(Boolean);
}

export function notificationTitle({ kind, action }) {
  if (kind === 'note') return action === 'added' ? 'New student note' : 'Student note updated';
  switch (action) {
    case 'gate_entered': return kind === 'leave' ? 'Parent entered for leave pickup' : 'Parent entered for visit';
    case 'gate_exited': return 'Parent left after visit';
    case 'gate_exited_together': return 'Parent and student left the gate';
    case 'gate_returned': return kind === 'leave' ? 'Student returned from leave' : 'Student returned from visit outing';
    case 'gate_returned_late': return 'Student returned late';
    case 'gate_returned_overdue': return 'Red alert: Student returned late';
    case 'gate_return_blocked': return 'Red alert: Return QR expired';
    default: break;
  }
  const label = kind === 'leave' ? 'Leave' : 'Visit';
  return action === 'submitted' ? 'New ' + label.toLowerCase() + ' request' : label + ' request ' + action;
}

export async function authorizedPushDetails(notice, user) {
  const context = await loadContext(notice);
  if (!await canReceiveNotification(notice, user, context)) return null;
  const name = context.student?.fullName?.replace(/\s+/gu, ' ').trim();
  const studentName = name && Array.from(name).slice(0, 80).join('');
  return {
    id: String(notice._id),
    title: notificationTitle(notice),
    studentName,
    action: notice.action,
    lateMinutes: context.request?.qrPass?.childReturnLateByMinutes
  };
}

export async function notificationFeed(records, user) {
  const branches = user.role === ROLES.COORDINATOR
    ? new Set((await SubDepartment.find({ coordinator: user.id }).select('_id').lean()).map(branch => String(branch._id)))
    : undefined;
  const roster = user.role === ROLES.TEACHER ? new Set((await teacherStudentIds(user.id)).map(String)) : undefined;
  const matching = kind => records.filter(item => item.kind === kind).map(item => item.subjectId);
  const [leave, visit] = await Promise.all([
    LeaveRequest.find({ _id: { $in: matching('leave') } }).select('requestId student requestedBy onBehalfOfParent personToMeet').lean(),
    VisitRequest.find({ _id: { $in: matching('visit') } }).select('requestId student requestedBy onBehalfOfParent personToMeet').lean()
  ]);
  const requests = new Map([...leave, ...visit].map(item => [String(item._id), item]));
  const studentIds = [...leave, ...visit].flatMap(request => request.student ? [request.student] : []);
  studentIds.push(...records.filter(item => item.kind === 'note').map(item => item.studentId));
  const students = new Map((await Student.find({ _id: { $in: studentIds } })
    .select('linkedStudent guardianEmail email subDepartments notes._id notes.visibility').lean())
    .map(student => [String(student._id), student]));
  return (await Promise.all(records.map(async notice => {
    let context = null;
    if (notice.kind === 'note') {
      const student = students.get(String(notice.studentId));
      const note = student?.notes?.find(note => sameId(note, notice.subjectId));
      if (note) context = { student, note };
    } else {
      const request = requests.get(String(notice.subjectId));
      if (request) context = { request, student: students.get(String(request.student)) };
    }
    if (!await canReceiveNotification(notice, user, context, branches, roster)) return null;
    const parent = user.role === ROLES.PARENT;
    let url;
    if (notice.kind === 'note') {
      url = parent ? '/parent-dashboard?tab=notes&studentId=' + notice.studentId : '/students/' + notice.studentId + '/profile#student-notes';
    } else if (user.role === ROLES.TEACHER) {
      url = '/students/' + context.student._id + '/profile#student-requests';
    } else {
      const filter = new URLSearchParams({ tab: parent ? 'requests' : notice.kind, requestId: context.request.requestId });
      url = (parent ? '/parent-dashboard?' : '/requests?') + filter.toString();
    }
    return {
      id: String(notice._id), title: notificationTitle(notice), url,
      readAt: notice.readAt, createdAt: notice.createdAt
    };
  }))).filter(Boolean);
}

export function validNoticeId(value) {
  return typeof value === 'string' && mongoose.isObjectIdOrHexString(value);
}
