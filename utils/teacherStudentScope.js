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
