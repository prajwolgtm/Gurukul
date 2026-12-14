import Student from '../models/Student.js';
import SubDepartment from '../models/SubDepartment.js';
import { ROLES } from './roles.js';

export const LEAVE_CREATORS = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR];

export async function staffStudentScope(user) {
  if (user.role !== ROLES.COORDINATOR) return {};
  const branches = await SubDepartment.find({ coordinator: user.id }).select('_id');
  return { subDepartments: { $in: branches.map(branch => branch._id) } };
}

export async function parentLeaveScope(user, delegatedOnly = false) {
  const links = [{ linkedStudent: user.id }];
  const email = user.email?.trim().toLowerCase();
  if (email) links.push({ guardianEmail: email, linkedStudent: null, email: { $ne: email } });
  const students = await Student.find({ $or: links }).select('_id');
  return { $or: [{ requestedBy: user.id }, { student: { $in: students.map(s => s._id) }, ...(delegatedOnly ? { onBehalfOfParent: true } : {}) }] };
}

export function requestParentContact(request) {
  if (request.onBehalfOfParent) return request.parentContact;
  return { name: request.requestedBy?.fullName, phone: request.requestedBy?.phone, email: request.requestedBy?.email };
}
