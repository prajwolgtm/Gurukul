import mongoose from 'mongoose';
import Teacher from '../models/Teacher.js';
import { ROLES } from './roles.js';

export async function teacherStudentIds(userId) {
  const profile = await Teacher.findOne({ user: userId }).select('+studentAudience').lean();
  return profile?.studentAudience?.assignedStudents || [];
}

export async function requireAssignedStudent(req, res, next) {
  if (req.user.role !== ROLES.TEACHER) return next();
  const studentId = req.params.studentId || req.params.id;
  try {
    const assigned = mongoose.isObjectIdOrHexString(studentId) && await Teacher.exists({
      user: req.user.id, 'studentAudience.assignedStudents': studentId
    });
    if (assigned) return next();
    return res.status(403).json({ success: false, message: 'You can only view students assigned to you.' });
  } catch (error) {
    return next(error);
  }
}

export const assignedClassFilter = userId => ({
  $or: [{ classTeacher: userId }, { 'additionalTeachers.teacher': userId }]
});

export async function teacherRosterSet(userId) {
  return new Set((await teacherStudentIds(userId)).map(String));
}

export function inTeacherRoster(entry, roster) {
  return roster.has(String(entry.student?._id || entry.student));
}

export function limitAttendanceToRoster(record, roster) {
  if (!roster) return record;
  const data = record.toObject();
  const attendance = data.attendance.filter(entry => inTeacherRoster(entry, roster));
  const count = status => attendance.filter(entry => entry.status === status).length;
  const presentCount = count('present'), lateCount = count('late');
  return {
    ...data,
    attendance,
    statistics: {
      totalStudents: attendance.length, presentCount, lateCount, absentCount: count('absent'),
      excusedCount: count('excused'), leftEarlyCount: count('left-early'),
      attendancePercentage: attendance.length ? Math.round((presentCount + lateCount) / attendance.length * 100) : 0
    }
  };
}
