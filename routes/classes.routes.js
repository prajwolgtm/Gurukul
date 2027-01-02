import express from 'express';
import { isCalendarDate } from '../utils/calendarDates.js';
import mongoose from 'mongoose';
import { auth } from '../middleware/auth.js';
import { permit, requireAccessLevel } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import { getCurrentAcademicYear } from '../utils/academicYear.js';
import SubjectClass from '../models/SubjectClass.js';
import ClassAttendance from '../models/ClassAttendance.js';
import Student from '../models/Student.js';
import Department from '../models/Department.js';
import SubDepartment from '../models/SubDepartment.js';
import Batch from '../models/Batch.js';
import User from '../models/User.js';

import {
  assignedClassFilter, teacherStudentIds, teacherRosterSet, inTeacherRoster, limitAttendanceToRoster
} from '../utils/teacherStudentScope.js';

import { buildExamStudentQuery, getStudentSelectFields, normalizeAudienceRule, resolveCustomStudentIds } from '../utils/studentAudience.js';

const router = express.Router();

function scopedClass(classData, roster) {
  if (!roster) return classData;
  const data = classData.toObject({ virtuals: true });
  const students = data.students.filter(entry => inTeacherRoster(entry, roster));
  const activeStudentsList = students.filter(student => student.status === 'active');
  const { averageAttendance, ...statistics } = data.statistics || {};
  return {
    ...data,
    students,
    activeStudentsList,
    studentCount: activeStudentsList.length,
    statistics: {
      ...statistics,
      totalStudents: students.length,
      activeStudents: activeStudentsList.length
    }
  };
}

// ==================== CLASS MANAGEMENT APIS ====================

// 🎓 GET /api/classes - Get classes accessible to current user
router.get('/', auth, permit(ROLES.TEACHER, ROLES.HOD, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.ADMIN, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      subject,
      academicYear,
      status = 'active',
      myClasses = 'false',
      showAllYears = 'false' // New parameter to show all years or just current
    } = req.query;

    let query = { isDeleted: false, status };
    
    // Default to current academic year if not specified and showAllYears is false
    if (!academicYear && showAllYears !== 'true') {
      const currentYear = getCurrentAcademicYear();
      query['academicInfo.academicYear'] = currentYear;
    } else if (academicYear) {
      query['academicInfo.academicYear'] = academicYear;
    }
    
    // Filter to only classes user can access
    if (myClasses === 'true' || req.user.role === ROLES.TEACHER) {
      Object.assign(query, assignedClassFilter(req.user.id));
    }
    
    if (academicYear) {
      query['academicInfo.academicYear'] = academicYear;
    }
    
    if (subject) {
      query.subject = new RegExp(subject, 'i');
    }
    
    if (search) {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { className: new RegExp(search, 'i') },
          { subject: new RegExp(search, 'i') },
          { description: new RegExp(search, 'i') }
        ]
      });
    }

    const options = {
      page: parseInt(page),
      limit: parseInt(limit),
      sort: { createdAt: -1 },
      populate: [
        { path: 'classTeacher', select: 'personalInfo.fullName email role fullName' },
        { path: 'additionalTeachers.teacher', select: 'personalInfo.fullName email role fullName' },
        { path: 'students.student', select: 'personalInfo.fullName studentId fullName admissionNo' },
        { path: 'students.academicSource.department', select: 'name code' },
        { path: 'students.academicSource.subDepartment', select: 'name code' },
        { path: 'students.academicSource.batch', select: 'name code' }
      ]
    };

    const classes = await SubjectClass.paginate(query, options);
    const roster = req.user.role === ROLES.TEACHER ? await teacherRosterSet(req.user.id) : null;

    res.json({
      success: true,
      message: 'Classes retrieved successfully',
      data: {
        classes: classes.docs.map(classData => scopedClass(classData, roster)),
        pagination: {
          currentPage: classes.page,
          totalPages: classes.totalPages,
          totalRecords: classes.totalDocs,
          hasNext: classes.hasNextPage,
          hasPrev: classes.hasPrevPage
        }
      }
    });
  } catch (error) {
    console.error('Error fetching classes:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch classes',
      error: error.message
    });
  }
});

async function classStudentAudience({
  selectionType, department, targetDepartments, subDepartments, batches,
  targetStandards, targetDepartmentStandard, customStudents = [], audienceCriteria = []
}) {
  const isId = value => typeof value === 'string' && mongoose.isObjectIdOrHexString(value);
  const toQuery = selection => ({ ...buildExamStudentQuery(selection), isDeleted: { $ne: true } });
  if (selectionType === 'custom') {
    if (!Array.isArray(customStudents) || !customStudents.every(isId) || !Array.isArray(audienceCriteria)) return null;
    const rules = audienceCriteria.map(normalizeAudienceRule);
    if (rules.some(rule => !rule) || (!rules.length && !customStudents.length)) return null;
    const ids = await resolveCustomStudentIds({ customStudents, audienceCriteria: rules });
    return toQuery({ selectionType, customStudents: ids });
  }
  if (selectionType === 'department' && targetDepartments !== undefined) {
    if (!Array.isArray(targetDepartments) || !targetDepartments.length ||
      !targetDepartments.every(id => isId(id) || id === '__all__')) return null;
    return toQuery({ selectionType, targetDepartments: targetDepartments.includes('__all__') ? [] : targetDepartments });
  }
  if (!department && selectionType === 'subDepartment' && subDepartments?.length &&
    Array.isArray(subDepartments) && subDepartments.every(isId)) {
    return toQuery({ selectionType, subDepartments });
  }
  if (!department && selectionType === 'batch' && batches?.length &&
    Array.isArray(batches) && batches.every(isId)) {
    return toQuery({ selectionType, batches });
  }
  const rule = normalizeAudienceRule({
    selectionType, targetDepartment: department, targetSubDepartments: subDepartments,
    targetBatches: batches, targetStandards, targetDepartmentStandard
  });
  return rule ? toQuery(rule) : null;
}

const classCreators = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.HOD];

const validSessionDates = dates => dates === undefined || (Array.isArray(dates) && dates.every(isCalendarDate));

function exactSchedule(schedule) {
  if (schedule?.sessionDates === undefined) return schedule;
  return { ...schedule, sessionDates: [...new Set(schedule.sessionDates)].sort(), dayOfWeek: [] };
}

router.post('/preview-students', auth, permit(...classCreators), async (req, res) => {
  try {
    const query = await classStudentAudience(req.body);
    if (!query) return res.status(400).json({ success: false, message: 'Choose a valid class student selection.' });
    const [totalStudents, students] = await Promise.all([
      Student.countDocuments(query),
      Student.find(query).select(getStudentSelectFields)
        .populate('department', 'name').sort({ fullName: 1, _id: 1 }).limit(25).lean()
    ]);
    res.json({ success: true, totalStudents, students });
  } catch (error) {
    console.error('Error previewing class students:', error);
    res.status(500).json({ success: false, message: 'Could not preview students' });
  }
});

// 🎓 POST /api/classes - Create new class
// Restrict creation to Admin/Principal/Coordinator/HOD
router.post('/', auth, permit(...classCreators), async (req, res) => {
  try {
    const {
      className, subject, description, students = [], selectionType,
      schedule, academicInfo, settings, additionalTeachers = [], classTeacher
    } = req.body;

    if (!validSessionDates(schedule?.sessionDates)) {
      return res.status(400).json({ success: false, message: 'Choose valid class dates.' });
    }

    // Validate required fields and set default academic year
    const academicYear = academicInfo?.academicYear || getCurrentAcademicYear();
    
    if (!className || !subject) {
      return res.status(400).json({
        success: false,
        message: 'Class name and subject are required'
      });
    }

    // Check if class already exists for this teacher
    const teacherId = classTeacher || req.user.id;
    const existingClass = await SubjectClass.findOne({
      classTeacher: teacherId,
      className,
      subject,
      'academicInfo.academicYear': academicYear,
      isDeleted: false
    });

    if (existingClass) {
      return res.status(400).json({
        success: false,
        message: 'A class with this name and subject already exists for the current academic year'
      });
    }

    let studentsToAdd = students;
    if (selectionType) {
      const query = await classStudentAudience(req.body);
      if (!query) return res.status(400).json({ success: false, message: 'Choose a valid class student selection.' });
      const matchingStudents = await Student.find(query).select('department subDepartments batches').lean();
      studentsToAdd = matchingStudents.map(student => ({
        studentId: student._id,
        academicSource: {
          department: student.department,
          subDepartment: student.subDepartments?.[0],
          batch: student.batches?.[0]
        }
      }));
    } else if (studentsToAdd.length) {
      const studentIds = studentsToAdd.map(student => student.studentId).filter(Boolean);
      if (!studentIds.length || studentIds.some(id => !mongoose.isObjectIdOrHexString(id))) {
        return res.status(400).json({ success: false, message: 'Some student IDs are invalid' });
      }
      const existingIds = new Set((await Student.distinct('_id', { _id: { $in: studentIds } })).map(String));
      studentsToAdd = studentsToAdd.filter(student => existingIds.has(String(student.studentId)));
    }

    // Create new class
    const newClass = new SubjectClass({
      className,
      subject,
      description,
      classTeacher: teacherId,
      students: studentsToAdd.map(s => ({
        student: s.studentId,
        academicSource: s.academicSource || {},
        rollNumber: s.rollNumber,
        seatNumber: s.seatNumber,
        notes: s.notes,
        status: 'active'
      })),
      schedule: exactSchedule(schedule) || {},
      academicInfo: {
        academicYear: academicYear,
        term: academicInfo?.term || 'annual',
        semester: academicInfo?.semester,
        credits: academicInfo?.credits || 1
      },
      settings: {
        attendanceRequired: true,
        minimumAttendancePercentage: 75,
        allowLateEntry: false,
        lateEntryGracePeriod: 10,
        autoMarkAbsent: false,
        autoMarkAbsentAfter: 30,
        enableNotifications: true,
        ...settings
      },
      additionalTeachers,
      status: 'active',
      createdBy: req.user.id
    });

    await newClass.save();

    // Populate the response
    await newClass.populate([
      { path: 'classTeacher', select: 'personalInfo.fullName email role fullName' },
      { path: 'students.student', select: 'personalInfo.fullName studentId admissionNo fullName' }
    ]);

    res.status(201).json({
      success: true,
      message: `Class created successfully with ${studentsToAdd.length} student(s)`,
      data: { class: newClass }
    });
  } catch (error) {
    console.error('Error creating class:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create class',
      error: error.message
    });
  }
});

// 🎓 GET /api/classes/:id - Get specific class details
router.get('/:id', auth, permit(ROLES.TEACHER, ROLES.HOD, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.ADMIN, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const classData = await SubjectClass.findOne({
      _id: req.params.id,
      isDeleted: false
    }).populate([
      { path: 'classTeacher', select: 'personalInfo.fullName email role fullName' },
      { path: 'additionalTeachers.teacher', select: 'personalInfo.fullName email role fullName' },
      { path: 'students.student', select: 'personalInfo.fullName studentId personalInfo.contact fullName admissionNo' },
      { path: 'students.academicSource.department', select: 'name code' },
      { path: 'students.academicSource.subDepartment', select: 'name code' },
      { path: 'students.academicSource.batch', select: 'name code' }
    ]);

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found'
      });
    }

    // Check if user can access this class
    if (req.user.role === ROLES.TEACHER) {
      // Get classTeacher ID (handle both populated and unpopulated cases)
      const classTeacherId = classData.classTeacher?._id?.toString() || 
                            classData.classTeacher?.toString() || 
                            classData.classTeacher;
      
      // Check if user is the class teacher
      const isClassTeacher = classTeacherId?.toString() === req.user.id.toString();
      
      // Check if user is an additional teacher
      const isAdditionalTeacher = classData.additionalTeachers?.some(t => {
        const teacherId = t.teacher?._id?.toString() || t.teacher?.toString() || t.teacher;
        return teacherId?.toString() === req.user.id.toString();
      });
      
      if (!isClassTeacher && !isAdditionalTeacher) {
      return res.status(403).json({
        success: false,
        message: 'Access denied to this class'
      });
      }
    }

    const roster = req.user.role === ROLES.TEACHER ? await teacherRosterSet(req.user.id) : null;
    // Get recent attendance sessions
    const recentSessions = await ClassAttendance.find({
      subjectClass: req.params.id,
      isDeleted: false
    })
    .sort({ sessionDate: -1 })
    .limit(5)
    .select('sessionId sessionDate sessionStartTime sessionEndTime statistics sessionStatus' + (roster ? ' attendance' : ''));

    res.json({
      success: true,
      message: 'Class details retrieved successfully',
      data: {
        class: scopedClass(classData, roster),
        recentSessions: roster ? recentSessions.map(session => {
          const { attendance, ...summary } = limitAttendanceToRoster(session, roster);
          return summary;
        }) : recentSessions
      }
    });
  } catch (error) {
    console.error('Error fetching class details:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch class details',
      error: error.message
    });
  }
});

// 🎓 PUT /api/classes/:id - Update class
router.put('/:id', auth, permit(ROLES.HOD, ROLES.PRINCIPAL, ROLES.ADMIN), async (req, res) => {
  try {
    const classData = await SubjectClass.findOne({
      _id: req.params.id,
      isDeleted: false
    });

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found'
      });
    }

    const updates = req.body;
    if (!validSessionDates(updates.schedule?.sessionDates)) {
      return res.status(400).json({ success: false, message: 'Choose valid class dates.' });
    }
    if (updates.schedule !== undefined) {
      const existingDates = classData.schedule?.sessionDates;
      updates.schedule = exactSchedule({
        ...classData.toObject().schedule, ...updates.schedule,
        sessionDates: updates.schedule?.sessionDates ?? existingDates
      });
    }
    delete updates._id;
    delete updates.createdBy;
    delete updates.createdAt;

    updates.lastModifiedBy = req.user.id;

    Object.assign(classData, updates);
    await classData.save();

    await classData.populate([
      { path: 'classTeacher', select: 'personalInfo.fullName email role fullName' },
      { path: 'students.student', select: 'personalInfo.fullName studentId fullName admissionNo' }
    ]);

    res.json({
      success: true,
      message: 'Class updated successfully',
      data: { class: classData }
    });
  } catch (error) {
    console.error('Error updating class:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update class',
      error: error.message
    });
  }
});

// 🎓 DELETE /api/classes/:id - Delete class (soft delete)
router.delete('/:id', auth, permit(ROLES.HOD, ROLES.PRINCIPAL, ROLES.ADMIN), async (req, res) => {
  try {
    const classData = await SubjectClass.findOne({
      _id: req.params.id,
      isDeleted: false
    });

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found'
      });
    }

    classData.isDeleted = true;
    classData.deletedAt = new Date();
    classData.deletedBy = req.user.id;
    classData.status = 'cancelled';

    await classData.save();

    res.json({
      success: true,
      message: 'Class deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting class:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete class',
      error: error.message
    });
  }
});

// ==================== STUDENT MANAGEMENT IN CLASSES ====================

// 👥 POST /api/classes/:id/students - Add students to class
router.post('/:id/students', auth, permit(ROLES.HOD, ROLES.PRINCIPAL, ROLES.ADMIN), async (req, res) => {
  try {
    const { students } = req.body; // Array of { studentId, academicSource, rollNumber, notes }

    if (!students || !Array.isArray(students) || students.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Students array is required'
      });
    }

    const classData = await SubjectClass.findOne({
      _id: req.params.id,
      isDeleted: false
    });

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found'
      });
    }

    // Validate students exist
    const studentIds = students.map(s => s.studentId).filter(id => id); // Filter out null/undefined
    
    if (studentIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No valid student IDs provided'
      });
    }
    
    // Validate ObjectIds
    const validObjectIds = studentIds.filter(id => mongoose.Types.ObjectId.isValid(id));
    
    if (validObjectIds.length !== studentIds.length) {
      return res.status(400).json({
        success: false,
        message: 'Some student IDs are invalid'
      });
    }
    
    const validStudents = await Student.find({ 
      _id: { $in: validObjectIds },
      isDeleted: false 
    });

    if (validStudents.length !== validObjectIds.length) {
      const missingCount = validObjectIds.length - validStudents.length;
      return res.status(400).json({
        success: false,
        message: `${missingCount} student(s) do not exist or have been deleted`
      });
    }

    // Add students to class
    const addedStudents = [];
    const errors = [];

    for (const studentData of students) {
      try {
        await classData.addStudent(
          studentData.studentId,
          studentData.academicSource || {},
          {
            rollNumber: studentData.rollNumber,
            seatNumber: studentData.seatNumber,
            notes: studentData.notes
          }
        );
        addedStudents.push(studentData.studentId);
      } catch (error) {
        errors.push({
          studentId: studentData.studentId,
          error: error.message
        });
      }
    }

    res.json({
      success: true,
      message: `${addedStudents.length} students added successfully`,
      data: {
        addedStudents,
        errors: errors.length > 0 ? errors : undefined
      }
    });
  } catch (error) {
    console.error('Error adding students to class:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add students to class',
      error: error.message
    });
  }
});

// 👥 DELETE /api/classes/:id/students/:studentId - Remove student from class
router.delete('/:id/students/:studentId', auth, permit(ROLES.HOD, ROLES.PRINCIPAL, ROLES.ADMIN), async (req, res) => {
  try {
    const { reason = 'dropped' } = req.body;

    const classData = await SubjectClass.findOne({
      _id: req.params.id,
      isDeleted: false
    });

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found'
      });
    }

    await classData.removeStudent(req.params.studentId, reason);

    res.json({
      success: true,
      message: 'Student removed from class successfully'
    });
  } catch (error) {
    console.error('Error removing student from class:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to remove student from class',
      error: error.message
    });
  }
});

// ==================== HELPER ROUTES FOR CLASS CREATION ====================

// 🏢 GET /api/classes/helpers/academic-entities - Get departments, sub-departments, and batches for class creation
router.get('/helpers/academic-entities', auth, permit(ROLES.TEACHER, ROLES.HOD, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.ADMIN, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const [departments, subDepartments, batches] = await Promise.all([
      Department.find({ isDeleted: false }).select('name code description'),
      SubDepartment.find({ isDeleted: false }).select('name code description department').populate('department', 'name'),
      Batch.find({ isDeleted: false }).select('name code description department subDepartment').populate([
        { path: 'department', select: 'name' },
        { path: 'subDepartment', select: 'name' }
      ])
    ]);

    res.json({
      success: true,
      message: 'Academic entities retrieved successfully',
      data: {
        departments,
        subDepartments,
        batches
      }
    });
  } catch (error) {
    console.error('Error fetching academic entities:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch academic entities',
      error: error.message
    });
  }
});

// 👥 GET /api/classes/helpers/students-by-entity - Get students filtered by academic entity
router.get('/helpers/students-by-entity', auth, permit(ROLES.TEACHER, ROLES.HOD, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.ADMIN, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const { 
      departmentId, 
      subDepartmentId, 
      batchId, 
      standard,
      academicYear,
      search,
      limit = 1000  // Increased limit to allow loading all students
    } = req.query;

    // Allow loading all students if no filters provided (for initial load)
    let query = { isDeleted: false, isActive: true };
    if (req.user.role === ROLES.TEACHER) {
      query._id = { $in: await teacherStudentIds(req.user.id) };
    }
    
    // Build query with correct Student schema fields
    if (departmentId) {
      query.department = departmentId;
    }
    
    if (subDepartmentId) {
      query.subDepartments = subDepartmentId;
    }
    
    if (batchId) {
      query.batches = batchId;
    }
    
    if (standard) {
      // Support both single standard and array of standards
      if (Array.isArray(standard)) {
        query.currentStandard = { $in: standard };
      } else {
        query.currentStandard = standard;
      }
    }
    
    // Search functionality
    if (search) {
      const searchRegex = new RegExp(search, 'i');
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { fullName: searchRegex },
          { admissionNo: searchRegex },
          { studentId: searchRegex }
        ]
      });
    }

    const students = await Student.find(query)
      .select('fullName admissionNo studentId department subDepartments batches')
      .populate([
        { path: 'department', select: 'name code' },
        { path: 'subDepartments', select: 'name code' },
        { path: 'batches', select: 'name code' }
      ])
      .limit(parseInt(limit))
      .sort({ fullName: 1 });

    res.json({
      success: true,
      message: 'Students retrieved successfully',
      data: { 
        students: students.map(student => ({
          _id: student._id,
          id: student._id,
          fullName: student.fullName,
          admissionNo: student.admissionNo || student.studentId,
          studentId: student.admissionNo || student.studentId,
          department: student.department,
          subDepartments: student.subDepartments,
          batches: student.batches
        }))
      }
    });
  } catch (error) {
    console.error('Error fetching students by entity:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch students',
      error: error.message
    });
  }
});

export default router;
