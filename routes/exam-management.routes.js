import express from 'express';
import Exam from '../models/Exam.js';
import Subject from '../models/Subject.js';
import TeacherAssignment from '../models/TeacherAssignment.js';
import SubjectClass from '../models/SubjectClass.js';
import Student from '../models/Student.js';
import ExamResult from '../models/ExamResult.js';
import ExamMarks from '../models/ExamMarks.js';
import Department from '../models/Department.js';
import SubDepartment from '../models/SubDepartment.js';
import Batch from '../models/Batch.js';
import { auth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import { getCurrentAcademicYear, getAcademicYearFromDate } from '../utils/academicYear.js';
import { buildExamSubjectsWithTeachers } from '../utils/subjectAccess.js';

const router = express.Router();
const examRemarksRoles = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.HOD, ROLES.TEACHER];

const toArray = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean);
  return [value].filter(Boolean);
};

const buildExamStudentQuery = ({
  selectionType,
  department,
  targetDepartment,
  departments,
  targetDepartments,
  subDepartments,
  targetSubDepartments,
  batches,
  targetBatches,
  targetStandards,
  targetDepartmentStandard,
  customStudents,
  search
}) => {
  const query = {
    isActive: true,
    status: 'active'
  };

  const departmentId = targetDepartment || department;
  const departmentIds = toArray(targetDepartments || departments).filter(id => id !== '__all__');
  const subDepartmentIds = toArray(targetSubDepartments || subDepartments);
  const batchIds = toArray(targetBatches || batches);
  const standards = toArray(targetStandards);

  if (selectionType === 'department') {
    if (departmentIds.length > 0) {
      query.department = { $in: departmentIds };
    } else if (departmentId) {
      query.department = departmentId;
    }
  }

  if (selectionType === 'departmentStandard') {
    if (departmentId) query.department = departmentId;
    if (targetDepartmentStandard) query.currentStandard = targetDepartmentStandard;
  }

  if (selectionType === 'subDepartment' && subDepartmentIds.length > 0) {
    if (departmentId) query.department = departmentId;
    query.subDepartments = { $in: subDepartmentIds };
  }

  if (selectionType === 'batch' && batchIds.length > 0) {
    if (departmentId) query.department = departmentId;
    query.batches = { $in: batchIds };
  }

  if (selectionType === 'standard' && standards.length > 0) {
    query.currentStandard = { $in: standards };
  }

  if (selectionType === 'custom') {
    query._id = { $in: toArray(customStudents) };
  }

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

  return query;
};

const getStudentSelectFields = 'admissionNo fullName currentStandard department subDepartments batches status';

const getUniqueStudentIdsFromCriteria = async (criteria = []) => {
  const rules = toArray(criteria).filter(rule => rule && typeof rule === 'object');
  if (rules.length === 0) return [];

  const idSet = new Set();
  for (const rule of rules) {
    const query = buildExamStudentQuery(rule);
    const students = await Student.find(query).select('_id').lean();
    students.forEach(student => idSet.add(student._id.toString()));
  }

  return Array.from(idSet);
};

const resolveCustomStudentIds = async ({ customStudents, audienceCriteria }) => {
  const manualIds = toArray(customStudents).map(student => student?._id || student).filter(Boolean);
  const criteriaIds = await getUniqueStudentIdsFromCriteria(audienceCriteria);
  return Array.from(new Set([...manualIds.map(String), ...criteriaIds.map(String)]));
};

// ==================== SUBJECTS ====================

// @route   GET /api/exams/subjects
// @desc    Get all subjects (active and inactive)
// @access  Private
router.get('/subjects', auth, async (req, res) => {
  try {
    const { includeInactive } = req.query;
    
    // By default, only return active subjects for dropdowns
    // But if includeInactive is true, return all subjects (for management view)
    const query = includeInactive === 'true' ? {} : { isActive: true };
    const subjects = await Subject.find(query)
      .populate('departments', 'name code')
      .populate('subDepartments', 'name code department')
      .populate('batches', 'name code standard')
      .populate('classes', 'className subject')
      .populate('teachers.teacher', 'fullName email role')
      .sort({ name: 1 });

    res.json({
      success: true,
      count: subjects.length,
      subjects
    });
  } catch (error) {
    console.error('Error fetching subjects:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching subjects',
      error: error.message
    });
  }
});

// @route   POST /api/exams/subjects
// @desc    Create new subject
// @access  Private (All except Parents)
router.post('/subjects', auth, async (req, res) => {
  try {
    const userRole = req.user.role;

    // Check permissions - all except parents
    if (userRole === ROLES.PARENT) {
      return res.status(403).json({
        success: false,
        message: 'Parents cannot create subjects'
      });
    }

    const { name, code, description, departments, subDepartments, batches, standards, classes, teachers } = req.body;

    // Validate required fields
    if (!name || !code) {
      return res.status(400).json({
        success: false,
        message: 'Name and code are required'
      });
    }

    const subject = new Subject({
      name,
      code,
      description,
      departments: toArray(departments),
      subDepartments: toArray(subDepartments),
      batches: toArray(batches),
      standards: toArray(standards),
      classes: toArray(classes),
      teachers: toArray(teachers).map(link => ({ teacher: link?.teacher || link, isPrimary: Boolean(link?.isPrimary) })),
      createdBy: req.user.id
    });

    await subject.save();

    res.status(201).json({
      success: true,
      message: 'Subject created successfully',
      subject
    });
  } catch (error) {
    console.error('Error creating subject:', error);
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: 'Subject code already exists'
      });
    }
    res.status(500).json({
      success: false,
      message: 'Error creating subject',
      error: error.message
    });
  }
});

router.put('/subjects/:id', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD), async (req, res) => {
  try {
    const subject = await Subject.findById(req.params.id);
    if (!subject) return res.status(404).json({ success: false, message: 'Subject not found' });

    const fields = ['name', 'code', 'description', 'departments', 'subDepartments', 'batches', 'standards', 'classes'];
    fields.forEach(field => {
      if (req.body[field] !== undefined) subject[field] = ['name', 'code', 'description'].includes(field)
        ? req.body[field]
        : toArray(req.body[field]);
    });
    if (req.body.teachers !== undefined) {
      subject.teachers = toArray(req.body.teachers).map(link => ({
        teacher: link?.teacher?._id || link?.teacher || link,
        isPrimary: Boolean(link?.isPrimary)
      }));
    }
    subject.updatedBy = req.user.id;
    await subject.save();
    await subject.populate([
      { path: 'departments', select: 'name code' },
      { path: 'subDepartments', select: 'name code department' },
      { path: 'batches', select: 'name code standard' },
      { path: 'classes', select: 'className subject' },
      { path: 'teachers.teacher', select: 'fullName email role' }
    ]);
    res.json({ success: true, message: 'Subject updated successfully', subject });
  } catch (error) {
    if (error.code === 11000) return res.status(400).json({ success: false, message: 'Subject code already exists' });
    res.status(500).json({ success: false, message: 'Error updating subject', error: error.message });
  }
});

// @route   DELETE /api/exams/subjects/:id
// @desc    Delete a subject (soft delete)
// @access  Private (Admin, Coordinator only)
router.delete('/subjects/:id', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL), async (req, res) => {
  try {
    const subject = await Subject.findById(req.params.id);
    
    if (!subject) {
      return res.status(404).json({
        success: false,
        message: 'Subject not found'
      });
    }

    if (req.query.permanent === 'true') {
      if (subject.isActive) return res.status(409).json({ success: false, message: 'Archive the subject first' });
      const references = await Promise.all([
        Exam.exists({ 'subjects.subject': subject._id }),
        ExamMarks.exists({ 'subjectMarks.subject': subject._id }),
        ExamResult.exists({ 'subjectMarks.subject': subject._id }),
        TeacherAssignment.exists({ subject: subject._id }),
        SubjectClass.exists({ subject: subject.name })
      ]);
      if (subject.classes?.length || references.some(Boolean)) return res.status(409).json({ success: false, message: 'Subject is linked to academic history and cannot be permanently deleted' });
      await Subject.deleteOne({ _id: subject._id, isActive: false });
      return res.json({ success: true, message: 'Archived subject permanently deleted' });
    }
    // Soft delete preserves historical exam, marks, and result references.
    subject.isActive = false;
    await subject.save();

    res.json({
      success: true,
      message: 'Subject deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting subject:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting subject',
      error: error.message
    });
  }
});

// ==================== EXAMS ====================

// @route   POST /api/exam-management/preview-students
// @desc    Preview active students for an exam audience before creating it
// @access  Private
router.post('/preview-students', auth, permit(ROLES.TEACHER, ROLES.HOD, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.ADMIN), async (req, res) => {
  try {
    const { limit = 8 } = req.body;
    const customIds = req.body.selectionType === 'custom'
      ? await resolveCustomStudentIds({
          customStudents: req.body.customStudents,
          audienceCriteria: req.body.audienceCriteria
        })
      : [];
    const query = req.body.selectionType === 'custom' && customIds.length > 0
      ? buildExamStudentQuery({ ...req.body, customStudents: customIds })
      : buildExamStudentQuery(req.body);
    const totalStudents = await Student.countDocuments(query);
    const students = await Student.find(query)
      .select(getStudentSelectFields)
      .populate('department', 'name code')
      .populate('subDepartments', 'name code')
      .populate('batches', 'name code academicYear')
      .sort({ fullName: 1 })
      .limit(Math.max(1, Math.min(parseInt(limit), 25)));

    res.json({
      success: true,
      totalStudents,
      students
    });
  } catch (error) {
    console.error('Error previewing exam students:', error);
    res.status(500).json({
      success: false,
      message: 'Error previewing exam students',
      error: error.message
    });
  }
});

// @route   GET /api/exams
// @desc    Get all exams with filtering
// @access  Private
router.get('/', auth, async (req, res) => {
  try {
    let {
      page = 1,
      limit = 20,
      department,
      subDepartment,
      batch,
      status,
      examType,
      createdBy,
      search,
      academicYear,
      showAllYears = 'false'
    } = req.query;

    // Normalize academicYear from query: treat "null"/"undefined"/empty as not provided
    if (academicYear === 'null' || academicYear === 'undefined' || academicYear === '') {
      academicYear = undefined;
    }

    // Build query
    let query = {};

    if (department) {
      query.$or = [
        { targetDepartment: department },
        { targetDepartments: department }
      ];
    }
    if (subDepartment) query.targetSubDepartments = subDepartment;
    if (batch) query.targetBatches = batch;
    if (status) query.status = status;
    if (examType) query.examType = examType;
    if (createdBy) query.createdBy = createdBy;

    if ([ROLES.TEACHER, ROLES.HOD].includes(req.user.role)) {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { invigilators: req.user.id },
          { 'subjects.teacherAccess.teacher': req.user.id },
          { createdBy: req.user.id }
        ]
      });
    }

    // Add search functionality
    if (search) {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { description: { $regex: search, $options: 'i' } }
        ]
      });
    }

    // Fetch all exams that match non-year filters
    console.log('📋 Exam query:', JSON.stringify(query));
    const examsRaw = await Exam.find(query)
      .select(examRemarksRoles.includes(req.user.role) ? '+remarks' : '-remarks')
      .populate('targetDepartment', 'name code')
      .populate('targetDepartments', 'name code')
      .populate('targetSubDepartments', 'name code')
      .populate('targetBatches', 'name code academicYear')
      .populate('subjects.subject', 'name code')
      .populate('subjects.teacherAccess.teacher', 'fullName email role')
      .populate('customStudents', 'admissionNo fullName')
      .populate('invigilators', 'fullName email role')
      .populate('createdBy', 'fullName email')
      .sort({ examDate: -1 });
    console.log('📋 Raw exams found:', examsRaw.length);

    // Apply academic year filtering
    const { getCurrentAcademicYear, getAcademicYearFromDate } = await import('../utils/academicYear.js');
    
    // Helper to normalize academic year format (handles both 2024-25 and 2024-2025)
    const normalizeYear = (year) => {
      if (!year) return null;
      const parts = year.split('-');
      if (parts.length !== 2) return year;
      const start = parts[0];
      let end = parts[1];
      if (end.length === 2) {
        end = start.substring(0, 2) + end;
      }
      return `${start}-${end}`;
    };

    let exams = examsRaw;
    if (showAllYears !== 'true') {
      const selectedYear = academicYear && academicYear !== 'all' 
        ? academicYear 
        : getCurrentAcademicYear();
      const normalizedSelectedYear = normalizeYear(selectedYear);
      
      exams = examsRaw.filter(exam => {
        const examYear = exam.academicYear || (exam.examDate ? getAcademicYearFromDate(exam.examDate) : null);
        return normalizeYear(examYear) === normalizedSelectedYear;
      });
      console.log('📋 After academic year filter:', exams.length, '(year:', selectedYear, ')');
    }

    // Manual pagination after filtering
    const total = exams.length;
    const start = (page - 1) * limit;
    const pagedExams = exams.slice(start, start + parseInt(limit));
    
    // Calculate eligible students count for each exam
    const examsWithCounts = await Promise.all(pagedExams.map(async (exam) => {
      let count = 0;
      try {
        if (exam.selectionType === 'custom') {
          count = await Student.countDocuments({
            _id: { $in: exam.customStudents || [] },
            isActive: true,
            status: 'active'
          });
        } else {
          let studentQuery = { 
            isActive: true, 
            status: 'active'
          };
          
          if (exam.selectionType === 'department') {
            if (exam.targetDepartments && exam.targetDepartments.length > 0) {
              if (exam.targetDepartments.includes('__all__')) {
                // All departments - count all active students
                count = await Student.countDocuments(studentQuery);
              } else {
                studentQuery.department = { $in: exam.targetDepartments.map(d => d._id || d) };
                count = await Student.countDocuments(studentQuery);
              }
            } else if (exam.targetDepartment) {
              studentQuery.department = exam.targetDepartment._id || exam.targetDepartment;
              count = await Student.countDocuments(studentQuery);
            } else {
              count = await Student.countDocuments(studentQuery);
            }
          } else if (exam.selectionType === 'subDepartment' && exam.targetSubDepartments.length > 0) {
            studentQuery.subDepartments = { $in: exam.targetSubDepartments.map(sd => sd._id || sd) };
            count = await Student.countDocuments(studentQuery);
          } else if (exam.selectionType === 'batch' && exam.targetBatches.length > 0) {
            studentQuery.batches = { $in: exam.targetBatches.map(b => b._id || b) };
            count = await Student.countDocuments(studentQuery);
          } else if (exam.selectionType === 'departmentStandard' && exam.targetDepartment && exam.targetDepartmentStandard) {
            studentQuery.department = exam.targetDepartment._id || exam.targetDepartment;
            studentQuery.currentStandard = exam.targetDepartmentStandard;
            count = await Student.countDocuments(studentQuery);
          } else if (exam.selectionType === 'standard' && exam.targetStandards && exam.targetStandards.length > 0) {
            studentQuery.currentStandard = { $in: exam.targetStandards };
            count = await Student.countDocuments(studentQuery);
          }
        }
      } catch (error) {
        console.error(`Error counting students for exam ${exam._id}:`, error);
        count = 0;
      }
      
      return {
        ...exam.toObject(),
        eligibleStudentsCount: count
      };
    }));

    res.json({
      success: true,
      count: examsWithCounts.length,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
      exams: examsWithCounts
    });
  } catch (error) {
    console.error('Error fetching exams:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching exams',
      error: error.message
    });
  }
});

// @route   GET /api/exams/:id
// @desc    Get single exam with eligible students
// @access  Private
router.get('/:id', auth, async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.id)
      .select(examRemarksRoles.includes(req.user.role) ? '+remarks' : '-remarks')
      .populate('targetDepartment', 'name code')
      .populate('targetDepartments', 'name code')
      .populate('targetSubDepartments', 'name code')
      .populate('targetBatches', 'name code academicYear')
      .populate('subjects.subject', 'name code category')
      .populate('subjects.teacherAccess.teacher', 'fullName email role')
      .populate('customStudents', 'admissionNo fullName')
      .populate('invigilators', 'fullName email role')
      .populate('createdBy', 'fullName email');

    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    if ([ROLES.TEACHER, ROLES.HOD].includes(req.user.role)) {
      const userId = req.user.id.toString();
      const hasAccess = exam.createdBy?._id?.toString() === userId ||
        exam.invigilators.some(teacher => (teacher?._id || teacher).toString() === userId) ||
        exam.subjects.some(subject => subject.teacherAccess?.some(link => (link.teacher?._id || link.teacher).toString() === userId));
      if (!hasAccess) return res.status(403).json({ success: false, message: 'You do not have access to this exam.' });
    }

    // Get students for this exam
    // Priority 1: Students who have results (preserve historical data)
    // Priority 2: Students who were eligible at exam creation time
    let eligibleStudents = [];
    let studentsWithResults = [];

    // Check if exam has results - if yes, get students from results (preserves historical data)
    const results = await ExamResult.find({ exam: exam._id }).select('student').lean();
    const marks = await ExamMarks.find({ exam: exam._id }).select('student').lean();
    
    const studentIdsFromResults = [
      ...results.map(r => r.student),
      ...marks.map(m => m.student)
    ].filter(Boolean);

    if (studentIdsFromResults.length > 0) {
      // Exam has results - show students from results (regardless of current status)
      studentsWithResults = await Student.find({
        _id: { $in: studentIdsFromResults },
        isActive: true,
        status: 'active'
      })
        .select(getStudentSelectFields)
        .populate('department', 'name code')
        .populate('subDepartments', 'name code')
        .populate('batches', 'name code academicYear')
        .sort({ fullName: 1 });
    }

    // Get eligible students based on exam scope (for exams without results yet)
    if (exam.selectionType === 'custom') {
      // For custom exams, use stored customStudents list
      eligibleStudents = await Student.find({
        _id: { $in: exam.customStudents.map(s => s._id || s) },
        isActive: true,
        status: 'active'
      })
        .select(getStudentSelectFields)
        .populate('department', 'name code')
        .populate('subDepartments', 'name code')
        .populate('batches', 'name code academicYear')
        .sort({ fullName: 1 });
    } else {
      let studentQuery = { 
        isActive: true,
        status: 'active' // Only active students for new exams
      };

      if (exam.selectionType === 'department') {
        // Handle multiple departments or "All Departments"
        if (exam.targetDepartments && exam.targetDepartments.length > 0) {
          if (exam.targetDepartments.includes('__all__')) {
            // All departments - no filter needed
          } else {
            // Multiple specific departments
            studentQuery.department = { $in: exam.targetDepartments.map(d => d._id || d) };
          }
        } else if (exam.targetDepartment) {
          // Single department (backward compatibility)
          studentQuery.department = exam.targetDepartment._id || exam.targetDepartment;
        }
      } else if (exam.selectionType === 'subDepartment' && exam.targetSubDepartments.length > 0) {
        studentQuery.subDepartments = { $in: exam.targetSubDepartments.map(sd => sd._id || sd) };
      } else if (exam.selectionType === 'batch' && exam.targetBatches.length > 0) {
        studentQuery.batches = { $in: exam.targetBatches.map(b => b._id || b) };
      } else if (exam.selectionType === 'departmentStandard' && exam.targetDepartment && exam.targetDepartmentStandard) {
        studentQuery.department = exam.targetDepartment._id || exam.targetDepartment;
        studentQuery.currentStandard = exam.targetDepartmentStandard;
      } else if (exam.selectionType === 'standard' && exam.targetStandards && exam.targetStandards.length > 0) {
        studentQuery.currentStandard = { $in: exam.targetStandards };
      }

      // Filter by academic year to prevent new students from appearing in old exams
      // Match students whose batches match the exam's academic year
      if (exam.academicYear && exam.targetBatches && exam.targetBatches.length > 0) {
        // Get batch IDs that match the exam's academic year
        const matchingBatches = await Batch.find({
          _id: { $in: exam.targetBatches.map(b => b._id || b) },
          academicYear: exam.academicYear
        }).select('_id').lean();
        
        if (matchingBatches.length > 0) {
          studentQuery.batches = { $in: matchingBatches.map(b => b._id) };
        } else {
          // If no batches match the academic year, set empty array to show no students
          studentQuery.batches = { $in: [] };
        }
      }

      eligibleStudents = await Student.find(studentQuery)
        .select(getStudentSelectFields)
        .populate('department', 'name code')
        .populate('subDepartments', 'name code')
        .populate('batches', 'name code academicYear')
        .sort({ fullName: 1 });
    }

    // Keep pending eligible students visible after partial marks entry.
    const studentsById = new Map();
    [...eligibleStudents, ...studentsWithResults].forEach(student => studentsById.set(student._id.toString(), student));
    const finalStudents = [...studentsById.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));

    res.json({
      success: true,
      exam,
      eligibleStudents: finalStudents,
      eligibleStudentsCount: finalStudents.length,
      hasResults: studentsWithResults.length > 0,
      note: 'Showing all active eligible students, including pending marks entries'
    });
  } catch (error) {
    console.error('Error fetching exam:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching exam',
      error: error.message
    });
  }
});

// @route   POST /api/exams
// @desc    Create new exam
// @access  Private (All except Parents)
router.post('/', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    // Check permissions - all except parents
    if (userRole === ROLES.PARENT) {
      return res.status(403).json({
        success: false,
        message: 'Parents cannot create exams'
      });
    }

    const {
      title, name, description, examScope, selectionType, department, departments, targetDepartments, subDepartments, batches,
      targetStandards, targetDepartmentStandard, customStudents, subjects, examDate, startTime, endTime, duration, examType,
      instructions, remarks, venue, useDivisions, divisions, accessTeachers, invigilators, audienceCriteria
    } = req.body;
    
    // Support both single department and multiple departments
    // If "__all__" is present, we treat it as "all departments" but DO NOT store it in Mongo
    let departmentsListRaw = targetDepartments || departments || (department ? [department] : []);
    let hasAllDepartmentsSentinel = false;
    if (Array.isArray(departmentsListRaw)) {
      if (departmentsListRaw.includes('__all__')) {
        hasAllDepartmentsSentinel = true;
      }
    }
    // Remove "__all__" from the stored list (we'll infer "all" when arrays are empty)
    let departmentsList = Array.isArray(departmentsListRaw)
      ? departmentsListRaw.filter(d => d && d !== '__all__')
      : [];

    // Use name if provided, otherwise use title (for backward compatibility)
    const examName = name || title;
    const examScopeValue = examScope || selectionType;
    const resolvedCustomStudents = examScopeValue === 'custom'
      ? await resolveCustomStudentIds({ customStudents, audienceCriteria })
      : toArray(customStudents);

    // Validate required fields
    if (!examName || !examScopeValue || !examDate || !subjects || subjects.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Required fields: name (or title), examScope (or selectionType), examDate, subjects'
      });
    }

    // Validate exam scope requirements
    if (examScopeValue === 'department') {
      const hasDepartments = departmentsList.length > 0;
      // Valid if:
      // - At least one specific department is selected, OR
      // - The "__all__" sentinel was present (meaning "all departments")
      if (!hasDepartments && !hasAllDepartmentsSentinel) {
        return res.status(400).json({
          success: false,
          message: 'At least one department or \"All Departments\" is required for department scope'
        });
      }
    }

    if (examScopeValue === 'subDepartment' && (!subDepartments || subDepartments.length === 0)) {
      return res.status(400).json({
        success: false,
        message: 'Sub-departments are required for sub-department scope'
      });
    }

    if (examScopeValue === 'batch' && (!batches || batches.length === 0)) {
      return res.status(400).json({
        success: false,
        message: 'Batches are required for batch scope'
      });
    }

    if (examScopeValue === 'departmentStandard') {
      if (!department) {
        return res.status(400).json({
          success: false,
          message: 'Department is required for department + standard scope'
        });
      }
      if (!targetDepartmentStandard) {
        return res.status(400).json({
          success: false,
          message: 'Standard is required for department + standard scope'
        });
      }
    }

    if (examScopeValue === 'standard' && (!targetStandards || targetStandards.length === 0)) {
      return res.status(400).json({
        success: false,
        message: 'Standards are required for standard scope'
      });
    }

    if (examScopeValue === 'custom' && resolvedCustomStudents.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Custom students are required for custom scope'
      });
    }

    // Validate subjects
    if (!Array.isArray(subjects) || subjects.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Subjects must be a non-empty array'
      });
    }

    // Extract subject IDs
    const subjectIds = subjects.map(s => {
      if (typeof s === 'string') {
        return s; // If subject is just an ID string
      }
      return s.subject || s._id; // If subject is an object
    });

    const validSubjects = await Subject.find({ _id: { $in: subjectIds } });
    if (validSubjects.length !== subjectIds.length) {
      return res.status(400).json({
        success: false,
        message: `Some subjects are invalid. Found ${validSubjects.length} valid out of ${subjectIds.length} requested.`,
        requested: subjectIds,
        found: validSubjects.map(s => s._id.toString())
      });
    }

    // Ensure all subjects have required fields
    const formattedSubjects = await buildExamSubjectsWithTeachers(subjects);

    // Map to model fields
    // examId will be auto-generated by the model's pre-save hook if not provided
    const examData = {
      name: examName,
      description,
      selectionType: examScopeValue,
      // Support both single and multiple departments
      // If no departments are stored (and sentinel was used), it means "all departments"
      targetDepartment: examScopeValue === 'department' && departmentsList.length === 1
        ? departmentsList[0]
        : undefined,
      targetDepartments: examScopeValue === 'department' && departmentsList.length > 1
        ? departmentsList
        : undefined,
      targetSubDepartments: subDepartments,
      targetBatches: batches,
      targetStandards: examScopeValue === 'standard' ? targetStandards : undefined,
      targetDepartmentStandard: examScopeValue === 'departmentStandard' ? targetDepartmentStandard : undefined,
      customStudents: examScopeValue === 'custom' ? resolvedCustomStudents : customStudents,
      subjects: formattedSubjects,
      examDate,
      startTime: startTime || '09:00',
      endTime: endTime || '12:00',
      duration: duration || 180,
      examType,
      instructions,
      venue,
      remarks,
      invigilators: toArray(accessTeachers || invigilators),
      academicYear: examDate ? getAcademicYearFromDate(new Date(examDate)) : getCurrentAcademicYear(),
      createdBy: userId
      // examId will be auto-generated by pre-save hook
    };

    const exam = new Exam(examData);
    
    console.log('📅 Exam academicYear:', examData.academicYear);
    console.log('📅 Exam examDate:', examDate);

    await exam.save();
    console.log('✅ Exam saved with ID:', exam._id, 'academicYear:', exam.academicYear);
    await exam.populate([
      { path: 'targetDepartment', select: 'name code' },
      { path: 'targetDepartments', select: 'name code' },
      { path: 'targetSubDepartments', select: 'name code' },
      { path: 'targetBatches', select: 'name code academicYear' },
      { path: 'subjects.subject', select: 'name code' },
      { path: 'subjects.teacherAccess.teacher', select: 'fullName email role' },
      { path: 'invigilators', select: 'fullName email role' },
      { path: 'createdBy', select: 'fullName email' }
    ]);

    res.status(201).json({
      success: true,
      message: 'Exam created successfully',
      exam
    });
  } catch (error) {
    console.error('Error creating exam:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating exam',
      error: error.message
    });
  }
});

// @route   PUT /api/exams/:id
// @desc    Update exam
// @access  Private (Creator/Admin/Coordinator)
router.put('/:id', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    const existingExam = await Exam.findById(req.params.id);
    if (!existingExam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    // Check permissions
    const canUpdate = [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL].includes(userRole) ||
                     existingExam.createdBy.toString() === userId;

    if (!canUpdate) {
      return res.status(403).json({
        success: false,
        message: 'Insufficient permissions'
      });
    }

    // Cannot update if exam is completed
    if (existingExam.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update completed exam'
      });
    }

    const {
      title, name, description, examScope, selectionType, department, targetDepartment, subDepartments, batches,
      customStudents, subjects, examDate, startTime, endTime, duration, examType,
      instructions, remarks, venue, status, accessTeachers, invigilators, targetDepartments, departments,
      targetStandards, targetDepartmentStandard, audienceCriteria
    } = req.body;

    const examName = name || title || existingExam.name;
    const examScopeValue = examScope || selectionType || existingExam.selectionType;
    const resolvedCustomStudents = customStudents !== undefined || audienceCriteria !== undefined
      ? await resolveCustomStudentIds({ customStudents, audienceCriteria })
      : existingExam.customStudents;

    // Validate subjects if provided (allow partial update without subjects)
    let formattedSubjects = existingExam.subjects;
    if (subjects) {
      if (!Array.isArray(subjects) || subjects.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Subjects must be a non-empty array'
        });
      }

      const subjectIds = subjects.map(s => {
        if (typeof s === 'string') return s;
        return s.subject || s._id;
      });

      const validSubjects = await Subject.find({ _id: { $in: subjectIds } });
      if (validSubjects.length !== subjectIds.length) {
        return res.status(400).json({
          success: false,
          message: `Some subjects are invalid. Found ${validSubjects.length} valid out of ${subjectIds.length} requested.`,
          requested: subjectIds,
          found: validSubjects.map(s => s._id.toString())
        });
      }

      formattedSubjects = await buildExamSubjectsWithTeachers(subjects);
    }

    const updateData = {
      name: examName,
      description,
      selectionType: examScopeValue,
      targetDepartment: targetDepartment || department,
      targetDepartments: examScopeValue === 'department' ? toArray(targetDepartments || departments).filter(d => d !== '__all__') : undefined,
      targetSubDepartments: subDepartments,
      targetBatches: batches,
      targetStandards: examScopeValue === 'standard' ? targetStandards : undefined,
      targetDepartmentStandard: examScopeValue === 'departmentStandard' ? targetDepartmentStandard : undefined,
      customStudents: examScopeValue === 'custom' ? resolvedCustomStudents : customStudents,
      examDate,
      startTime,
      endTime,
      duration,
      examType,
      instructions,
      venue,
      ...(remarks !== undefined && { remarks }),
      invigilators: accessTeachers !== undefined || invigilators !== undefined
        ? toArray(accessTeachers || invigilators)
        : existingExam.invigilators,
      status
    };
    
    // Update academicYear if examDate is provided
    if (examDate) {
      updateData.academicYear = getAcademicYearFromDate(new Date(examDate));
    }

    // Only set subjects if they were provided in the request
    if (subjects) {
      updateData.subjects = formattedSubjects;
    }

    const updatedExam = await Exam.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    ).populate([
      { path: 'targetDepartment', select: 'name code' },
      { path: 'targetSubDepartments', select: 'name code' },
      { path: 'targetBatches', select: 'name code academicYear' },
      { path: 'subjects.subject', select: 'name code' },
      { path: 'subjects.teacherAccess.teacher', select: 'fullName email role' },
      { path: 'invigilators', select: 'fullName email role' },
      { path: 'createdBy', select: 'fullName email' }
    ]);

    res.json({
      success: true,
      message: 'Exam updated successfully',
      exam: updatedExam
    });
  } catch (error) {
    console.error('Error updating exam:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating exam',
      error: error.message
    });
  }
});

// @route   DELETE /api/exams/:id
// @desc    Delete exam
// @access  Private (Creator/Admin/Coordinator)
router.delete('/:id', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    const exam = await Exam.findById(req.params.id);
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    // Check permissions
    const canDelete = [ROLES.ADMIN, ROLES.COORDINATOR].includes(userRole) || 
                     exam.createdBy.toString() === userId;

    if (!canDelete) {
      return res.status(403).json({
        success: false,
        message: 'Insufficient permissions'
      });
    }

    // Cannot delete if exam has results
    const resultsCount = await ExamResult.countDocuments({ exam: req.params.id });
    if (resultsCount > 0) {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete exam with existing results'
      });
    }

    await Exam.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: 'Exam deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting exam:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting exam',
      error: error.message
    });
  }
});

export default router;
