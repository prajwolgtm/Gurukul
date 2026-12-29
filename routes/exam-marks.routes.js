import express from 'express';
import mongoose from 'mongoose';
import ExamMarks from '../models/ExamMarks.js';
import Exam from '../models/Exam.js';
import ExamResult from '../models/ExamResult.js';
import Student from '../models/Student.js';
import Subject from '../models/Subject.js';
import { auth } from '../middleware/auth.js';
import { ROLES } from '../utils/roles.js';
import { canEnterSubjectMarks, examMarksAudience } from '../utils/subjectAccess.js';
import { referenceId } from '../utils/resultReport.js';

import { requireAssignedStudent, teacherStudentIds } from '../utils/teacherStudentScope.js';

const router = express.Router();
const canManageAllExamMarks = role => [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL].includes(role);

// @route   GET /api/exam-marks/exam/:examId
// @desc    Get all marks for an exam
// @access  Private
router.get('/exam/:examId', auth, async (req, res) => {
  if (req.user.role === ROLES.PARENT) return res.status(403).json({ success: false, message: 'Published results are available in the parent dashboard.' });
  try {
    const { examId } = req.params;
    const { page = 1, limit = 50, search = '', entryOnly } = req.query;

    // Verify exam exists
    const exam = await Exam.findById(examId);
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    const userId = String(req.user.id);
    const teacherEntry = req.user.role === ROLES.TEACHER && entryOnly === 'true';
    const hasWholeExamView = exam.invigilators?.some(teacher => referenceId(teacher) === userId);
    const assignedSubjects = exam.subjects.filter(item => item.teacherAccess?.some(link => referenceId(link.teacher) === userId));
    const canReadAll = canManageAllExamMarks(req.user.role) || hasWholeExamView;
    if (!canReadAll && !assignedSubjects.length && !(teacherEntry && referenceId(exam.createdBy) === userId)) {
      return res.status(403).json({ success: false, message: 'You do not have access to any subject in this exam.' });
    }

    const visibleSubjects = teacherEntry
      ? assignedSubjects.filter(item => canEnterSubjectMarks(item, userId))
      : canReadAll ? exam.subjects : assignedSubjects;
    const allowedSubjectIds = new Set(visibleSubjects.map(item => referenceId(item.subject)));
    await exam.populate('subjects.subject', 'name code');

    const studentFilter = teacherEntry
      ? await examMarksAudience(exam) : { status: 'active', isActive: true };
    if (req.user.role === ROLES.TEACHER && !teacherEntry) studentFilter._id = { $in: await teacherStudentIds(req.user.id) };
    if (search) {
      studentFilter.$or = [
        { fullName: { $regex: search, $options: 'i' } },
        { admissionNo: { $regex: search, $options: 'i' } }
      ];
    }
    const activeStudents = await Student.find(studentFilter).select('_id').lean();
    const query = { exam: examId, student: { $in: activeStudents.map(student => student._id) } };
    if (teacherEntry) query['subjectMarks.subject'] = { $in: [...allowedSubjectIds] };

    const options = {
      page: parseInt(page),
      limit: parseInt(limit),
      sort: { 'student.fullName': 1 },
      populate: [
        {
          path: 'student',
          select: 'admissionNo fullName department subDepartments batches',
          populate: [
            { path: 'department', select: 'name code' },
            { path: 'subDepartments', select: 'name code' },
            { path: 'batches', select: 'name code academicYear' }
          ]
        },
        { path: 'subjectMarks.subject', select: 'name code' },
        { path: 'enteredBy', select: 'fullName' },
        { path: 'verifiedBy', select: 'fullName' }
      ]
    };

    const result = await ExamMarks.paginate(query, options);

    res.json({
      success: true,
      examMarks: result.docs.map(document => {
        const marks = document.toObject();
        marks.subjectMarks = marks.subjectMarks.filter(item => allowedSubjectIds.has(referenceId(item.subject)));
        return teacherEntry ? { _id: marks._id, student: marks.student, subjectMarks: marks.subjectMarks } : marks;
      }),
      pagination: {
        currentPage: result.page,
        totalPages: result.totalPages,
        totalMarks: result.totalDocs,
        hasNextPage: result.hasNextPage,
        hasPrevPage: result.hasPrevPage
      },
      exam: {
        _id: exam._id,
        name: exam.name,
        examDate: exam.examDate,
        subjects: visibleSubjects
      }
    });

  } catch (error) {
    console.error('❌ Error fetching exam marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching exam marks',
      error: error.message
    });
  }
});

// @route   GET /api/exam-marks/student/:studentId
// @desc    Get all marks for a student
// @access  Private
router.get('/student/:studentId', auth, requireAssignedStudent, async (req, res) => {
  if (req.user.role === ROLES.PARENT) return res.status(403).json({ success: false, message: 'Published results are available in the parent dashboard.' });
  try {
    const { studentId } = req.params;
    const { academicYear = '2024-25' } = req.query;

    // Verify student exists
    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    // Get all exam marks for the student
    const examMarks = await ExamMarks.find({ student: studentId })
      .populate({
        path: 'exam',
        match: academicYear ? { academicYear } : {},
        select: 'name examDate examType academicYear status',
        populate: { path: 'subjects.subject', select: 'name code' }
      })
      .populate('subjectMarks.subject', 'name code')
      .sort({ 'exam.examDate': -1 });

    // Filter out marks where exam is null (due to academicYear filter)
    const filteredMarks = examMarks.filter(mark => mark.exam !== null);

    res.json({
      success: true,
      examMarks: filteredMarks,
      student: {
        _id: student._id,
        admissionNo: student.admissionNo,
        fullName: student.fullName
      }
    });

  } catch (error) {
    console.error('❌ Error fetching student marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching student marks',
      error: error.message
    });
  }
});

// @route   GET /api/exam-marks/:examId/:studentId
// @desc    Get marks for a specific exam and student
// @access  Private
router.get('/:examId/:studentId', auth, requireAssignedStudent, async (req, res) => {
  if (req.user.role === ROLES.PARENT) return res.status(403).json({ success: false, message: 'Published results are available in the parent dashboard.' });
  try {
    const { examId, studentId } = req.params;

    const examMarks = await ExamMarks.findOne({
      exam: examId,
      student: studentId
    })
      .populate('exam', 'name examDate subjects')
      .populate('student', 'admissionNo fullName')
      .populate('subjectMarks.subject', 'name code')
      .populate('enteredBy', 'fullName')
      .populate('verifiedBy', 'fullName');

    if (!examMarks) {
      return res.status(404).json({
        success: false,
        message: 'Exam marks not found'
      });
    }

    res.json({
      success: true,
      examMarks
    });

  } catch (error) {
    console.error('❌ Error fetching exam marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching exam marks',
      error: error.message
    });
  }
});

// @route   POST /api/exam-marks
// @desc    Create/Update exam marks for a student
// @access  Private (All except Parents)
router.post('/', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    // Check permissions - all except parents
    if (userRole === ROLES.PARENT) {
      return res.status(403).json({
        success: false,
        message: 'Parents cannot enter exam marks'
      });
    }

    const {
      exam,
      student,
      subjectMarks,
      isPresent = true,
      absentReason,
      remarks,
      teacherRemarks
    } = req.body;

    // Validate required fields
    if (!exam || !student || !subjectMarks || subjectMarks.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Exam, student, and subject marks are required'
      });
    }

    // Verify exam and student exist
    const [examDoc, studentDoc] = await Promise.all([
      Exam.findById(exam),
      Student.findById(student)
    ]);

    if (!examDoc) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    if (!canManageAllExamMarks(userRole)) {
      const unauthorized = subjectMarks.some(mark => {
        const config = examDoc.subjects.find(item => item.subject.toString() === (mark.subject?._id || mark.subject).toString());
        return !config?.teacherAccess?.some(link => link.teacher.toString() === userId.toString() && link.permission === 'edit');
      });
      if (unauthorized) return res.status(403).json({ success: false, message: 'You can edit marks only for subjects assigned to you.' });
    }

    if (userRole === ROLES.TEACHER && !(await teacherStudentIds(userId)).some(id => String(id) === String(student))) {
      return res.status(403).json({ success: false, message: 'Use subject-wise marks entry for your exam assignment.' });
    }

    if (!studentDoc) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    // Validate subject marks
    const examSubjects = examDoc.subjects.map(s => s.subject.toString());
    const providedSubjects = subjectMarks.map(sm => sm.subject.toString());

    // Check if all exam subjects have marks
    const missingSubjects = examSubjects.filter(es => !providedSubjects.includes(es));
    if (missingSubjects.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Marks missing for some exam subjects'
      });
    }

    // Calculate totals
    const totalMarksObtained = subjectMarks.reduce((sum, sm) => sum + sm.marksObtained, 0);
    const totalMaxMarks = subjectMarks.reduce((sum, sm) => sum + sm.maxMarks, 0);

    // Check if marks already exist
    let examMarks = await ExamMarks.findOne({ exam, student });

    if (examMarks) {
      // Update existing marks
      examMarks.subjectMarks = subjectMarks;
      examMarks.totalMarksObtained = totalMarksObtained;
      examMarks.totalMaxMarks = totalMaxMarks;
      examMarks.isPresent = isPresent;
      examMarks.absentReason = absentReason;
      examMarks.remarks = remarks;
      examMarks.teacherRemarks = teacherRemarks;
      examMarks.enteredBy = userId;
      examMarks.status = 'submitted';

      await examMarks.save();
    } else {
      // Create new marks
      examMarks = new ExamMarks({
        exam,
        student,
        subjectMarks,
        totalMarksObtained,
        totalMaxMarks,
        isPresent,
        absentReason,
        remarks,
        teacherRemarks,
        enteredBy: userId,
        status: 'submitted'
      });

      await examMarks.save();
    }

    // Populate references before sending response
    await examMarks.populate([
      { path: 'exam', select: 'name examDate' },
      { path: 'student', select: 'admissionNo fullName' },
      { path: 'subjectMarks.subject', select: 'name code' },
      { path: 'enteredBy', select: 'fullName' }
    ]);

    res.json({
      success: true,
      message: examMarks.isNew ? 'Exam marks created successfully' : 'Exam marks updated successfully',
      examMarks
    });

  } catch (error) {
    console.error('❌ Error saving exam marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving exam marks',
      error: error.message
    });
  }
});

// @route   POST /api/exam-marks/bulk
// @desc    Bulk create/update exam marks
// @access  Private (All except Parents)
router.post('/bulk', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    // Check permissions - all except parents
    if (userRole === ROLES.PARENT) {
      return res.status(403).json({
        success: false,
        message: 'Parents cannot enter exam marks'
      });
    }

    const { examId, marksData } = req.body;

    if (!examId || !marksData || !Array.isArray(marksData) || marksData.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Exam ID and marks data array are required'
      });
    }

    // Verify exam exists
    const exam = await Exam.findById(examId);
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    if (!canManageAllExamMarks(userRole)) {
      return res.status(403).json({ success: false, message: 'Use subject-wise marks entry for your assigned subjects.' });
    }

    const results = {
      success: [],
      errors: [],
      total: marksData.length
    };

    for (let i = 0; i < marksData.length; i++) {
      const markData = marksData[i];
      
      try {
        const {
          student,
          subjectMarks,
          isPresent = true,
          absentReason,
          remarks,
          teacherRemarks
        } = markData;

        // Validate required fields
        if (!student || !subjectMarks || subjectMarks.length === 0) {
          results.errors.push({
            row: i + 1,
            error: 'Student and subject marks are required'
          });
          continue;
        }

        // Calculate totals
        const totalMarksObtained = subjectMarks.reduce((sum, sm) => sum + sm.marksObtained, 0);
        const totalMaxMarks = subjectMarks.reduce((sum, sm) => sum + sm.maxMarks, 0);

        // Check if marks already exist
        let examMarks = await ExamMarks.findOne({ exam: examId, student });

        if (examMarks) {
          // Update existing marks
          examMarks.subjectMarks = subjectMarks;
          examMarks.totalMarksObtained = totalMarksObtained;
          examMarks.totalMaxMarks = totalMaxMarks;
          examMarks.isPresent = isPresent;
          examMarks.absentReason = absentReason;
          examMarks.remarks = remarks;
          examMarks.teacherRemarks = teacherRemarks;
          examMarks.enteredBy = userId;
          examMarks.status = 'submitted';

          await examMarks.save();
        } else {
          // Create new marks
          examMarks = new ExamMarks({
            exam: examId,
            student,
            subjectMarks,
            totalMarksObtained,
            totalMaxMarks,
            isPresent,
            absentReason,
            remarks,
            teacherRemarks,
            enteredBy: userId,
            status: 'submitted'
          });

          await examMarks.save();
        }

        results.success.push({
          row: i + 1,
          student: student,
          action: examMarks.isNew ? 'created' : 'updated'
        });

      } catch (error) {
        results.errors.push({
          row: i + 1,
          error: error.message
        });
      }
    }

    res.json({
      success: true,
      message: `Bulk marks entry completed. ${results.success.length} entries processed, ${results.errors.length} errors.`,
      results
    });

  } catch (error) {
    console.error('❌ Error in bulk marks entry:', error);
    res.status(500).json({
      success: false,
      message: 'Error in bulk marks entry',
      error: error.message
    });
  }
});

// @route   POST /api/exam-marks/subject-bulk
// @desc    Enter/update one subject's marks for many students
// @access  Private (All except Parents)
router.post('/subject-bulk', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    if (userRole === ROLES.PARENT) {
      return res.status(403).json({
        success: false,
        message: 'Parents cannot enter exam marks'
      });
    }

    const { examId, subjectId, marksRows = [] } = req.body;

    if (!examId || !subjectId || !Array.isArray(marksRows)) {
      return res.status(400).json({
        success: false,
        message: 'Exam ID, subject ID, and marks rows are required'
      });
    }

    const exam = await Exam.findById(examId).populate('subjects.subject', 'name code');
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    if (exam.resultsPublished || exam.isDeleted) {
      return res.status(409).json({ success: false, message: 'Marks are locked for this exam.' });
    }

    const examSubject = exam.subjects.find(s => (s.subject._id || s.subject).toString() === subjectId.toString());
    if (!examSubject) {
      return res.status(400).json({
        success: false,
        message: 'Selected subject is not part of this exam'
      });
    }

    const fullAccessRoles = [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL];
    const subjectPermission = examSubject.teacherAccess?.find(link => (link.teacher?._id || link.teacher).toString() === userId.toString());
    if (!fullAccessRoles.includes(userRole) && subjectPermission?.permission !== 'edit') {
      return res.status(403).json({
        success: false,
        message: subjectPermission?.permission === 'view'
          ? 'You have view-only access to this subject'
          : 'You are not assigned to enter marks for this subject'
      });
    }

    const activeRows = marksRows.filter(row => row.student && (
      row.isPresent === false ||
      (row.divisionMarks && row.divisionMarks.some(mark => mark.marksObtained !== '' && mark.marksObtained !== null && mark.marksObtained !== undefined)) ||
      (row.marksObtained !== '' && row.marksObtained !== null && row.marksObtained !== undefined)
    ));
    if (userRole === ROLES.TEACHER) {
      const studentIds = [...new Set(activeRows.map(row => String(row.student)))];
      const audience = await examMarksAudience(exam);
      const eligible = await Student.countDocuments({ $and: [audience, { _id: { $in: studentIds } }] });
      if (eligible !== studentIds.length) {
        return res.status(403).json({ success: false, message: 'You can only enter marks for students eligible for this exam.' });
      }
    }
    const publishedStudents = new Set((await ExamResult.distinct('student', {
      exam: exam._id, student: { $in: activeRows.map(row => row.student) }, isDeleted: { $ne: true },
      $or: [{ isPublished: true }, { 'result.isPublished': true }]
    })).map(String));
    const results = { success: [], errors: [], total: activeRows.length };

    for (let i = 0; i < activeRows.length; i++) {
      const row = activeRows[i];
      try {
        const hasMark = value => value !== '' && value !== null && value !== undefined;
        if (row.isPresent !== false && examSubject.useDivisions &&
          !(examSubject.divisions || []).every((_, index) => hasMark(row.divisionMarks?.[index]?.marksObtained))) {
          results.errors.push({ row: i + 1, student: row.student, error: 'Enter marks for every division.' });
          continue;
        }
        const divisionMarks = examSubject.useDivisions
          ? (examSubject.divisions || []).map((division, index) => ({
              divisionName: division.name,
              marksObtained: row.isPresent === false ? 0 : Number(row.divisionMarks?.[index]?.marksObtained || 0),
              maxMarks: division.maxMarks || 10
            }))
          : [];
        const invalidDivision = divisionMarks.find(mark => Number.isNaN(mark.marksObtained) || mark.marksObtained < 0 || mark.marksObtained > mark.maxMarks);
        if (invalidDivision) {
          results.errors.push({ row: i + 1, student: row.student, error: `${invalidDivision.divisionName} must be between 0 and ${invalidDivision.maxMarks}` });
          continue;
        }
        const marksObtained = row.isPresent === false
          ? 0
          : examSubject.useDivisions
            ? divisionMarks.reduce((sum, mark) => sum + mark.marksObtained, 0)
            : Number(row.marksObtained);
        const maxMarks = Number(examSubject.maxMarks || 100);

        if (Number.isNaN(marksObtained) || marksObtained < 0 || marksObtained > maxMarks) {
          results.errors.push({
            row: i + 1,
            student: row.student,
            error: `Marks must be between 0 and ${maxMarks}`
          });
          continue;
        }

        let examMarks = await ExamMarks.findOne({ exam: examId, student: row.student });
        if (publishedStudents.has(String(row.student)) || examMarks?.status === 'published' || examMarks?.isPublished) {
          results.errors.push({ row: i + 1, student: row.student, error: 'Published marks are locked.' });
          continue;
        }
        if (examMarks) {
          // Do not overwrite changes from another marks-entry session or a concurrent publication.
          examMarks.$where = {
            updatedAt: examMarks.$isDefault('updatedAt') ? null : examMarks.updatedAt ?? null,
            status: { $ne: 'published' }
          };
        }
        const initializedSubjectMarks = [{
          subject: subjectId,
          marksObtained,
          maxMarks,
          passingMarks: examSubject.passingMarks || 40,
          useDivisions: examSubject.useDivisions || false,
          divisionMarks,
          remarks: row.internalRemarks || row.remarks || undefined,
          internalRemarks: row.internalRemarks || undefined,
          teacherRemarks: row.teacherRemarks || undefined,
          isPresent: row.isPresent !== false,
          absentReason: row.absentReason || undefined
        }];

        if (!examMarks) {
          examMarks = new ExamMarks({
            exam: examId,
            student: row.student,
            subjectMarks: initializedSubjectMarks,
            totalMarksObtained: 0,
            totalMaxMarks: initializedSubjectMarks.reduce((sum, mark) => sum + mark.maxMarks, 0),
            isPresent: row.isPresent !== false,
            enteredBy: userId,
            status: 'submitted'
          });
        }

        const subjectIndex = examMarks.subjectMarks.findIndex(mark => mark.subject.toString() === subjectId.toString());
        const subjectMark = {
          subject: subjectId,
          marksObtained,
          maxMarks,
          passingMarks: examSubject.passingMarks || 40,
          useDivisions: examSubject.useDivisions || false,
          divisionMarks,
          remarks: row.internalRemarks || row.remarks || undefined,
          internalRemarks: row.internalRemarks || undefined,
          teacherRemarks: row.teacherRemarks || undefined,
          isPresent: row.isPresent !== false,
          absentReason: row.absentReason || undefined
        };

        if (subjectIndex >= 0) {
          const existingSubjectMark = examMarks.subjectMarks[subjectIndex].toObject?.() || examMarks.subjectMarks[subjectIndex];
          examMarks.subjectMarks[subjectIndex] = { ...existingSubjectMark, ...subjectMark };
        } else {
          examMarks.subjectMarks.push(subjectMark);
        }

        examMarks.enteredBy = userId;
        examMarks.status = 'submitted';
        examMarks.isPresent = examMarks.subjectMarks.some(mark => mark.isPresent !== false);
        examMarks.teacherRemarks = row.teacherRemarks || examMarks.teacherRemarks;
        examMarks.remarks = row.internalRemarks || examMarks.remarks;

        await examMarks.save();

        results.success.push({
          row: i + 1,
          student: row.student,
          marksObtained,
          marksId: examMarks._id,
          subjectMark: examMarks.subjectMarks.find(mark => String(mark.subject) === String(subjectId)),
          ...(userRole !== ROLES.TEACHER && { overallPercentage: examMarks.overallPercentage, isPassed: examMarks.isPassed })
        });
      } catch (error) {
        results.errors.push({
          row: i + 1,
          student: row.student,
          error: error.name === 'DocumentNotFoundError' || error.name === 'VersionError' || error.code === 11000
            ? 'Marks changed in another session. Retry saving.' : error.message
        });
      }
    }

    res.json({
      success: true,
      message: `Subject marks saved for ${results.success.length} student(s).`,
      results
    });
  } catch (error) {
    console.error('❌ Error in subject-wise bulk marks entry:', error);
    res.status(500).json({
      success: false,
      message: 'Error in subject-wise bulk marks entry',
      error: error.message
    });
  }
});

// @route   PUT /api/exam-marks/:id/verify
// @desc    Verify exam marks
// @access  Private (Admin/Coordinator/Principal)
router.put('/:id/verify', auth, async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    // Check permissions
    const allowedRoles = [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL];
    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to verify exam marks'
      });
    }

    const examMarks = await ExamMarks.findById(req.params.id);
    if (!examMarks) {
      return res.status(404).json({
        success: false,
        message: 'Exam marks not found'
      });
    }

    examMarks.status = 'verified';
    examMarks.verifiedBy = userId;
    examMarks.verificationDate = new Date();

    await examMarks.save();

    await examMarks.populate([
      { path: 'exam', select: 'name examDate' },
      { path: 'student', select: 'admissionNo fullName' },
      { path: 'verifiedBy', select: 'fullName' }
    ]);

    res.json({
      success: true,
      message: 'Exam marks verified successfully',
      examMarks
    });

  } catch (error) {
    console.error('❌ Error verifying exam marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error verifying exam marks',
      error: error.message
    });
  }
});

// @route   PUT /api/exam-marks/:id/publish
// @desc    Publish exam marks
// @access  Private (Admin/Coordinator/Principal)
router.put('/:id/publish', auth, async (req, res) => {
  try {
    const userRole = req.user.role;

    // Check permissions
    const allowedRoles = [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL];
    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to publish exam marks'
      });
    }

    const examMarks = await ExamMarks.findById(req.params.id);
    if (!examMarks) {
      return res.status(404).json({
        success: false,
        message: 'Exam marks not found'
      });
    }

    if (examMarks.status !== 'published' || !examMarks.publishedAt) examMarks.publishedAt = new Date();
    examMarks.status = 'published';

    await examMarks.save();

    res.json({
      success: true,
      message: 'Exam marks published successfully'
    });

  } catch (error) {
    console.error('❌ Error publishing exam marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error publishing exam marks',
      error: error.message
    });
  }
});

// @route   DELETE /api/exam-marks/:id
// @desc    Delete exam marks
// @access  Private (Admin/Coordinator)
router.delete('/:id', auth, async (req, res) => {
  try {
    const userRole = req.user.role;

    // Check permissions
    const allowedRoles = [ROLES.ADMIN, ROLES.COORDINATOR];
    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to delete exam marks'
      });
    }

    const examMarks = await ExamMarks.findById(req.params.id);
    if (!examMarks) {
      return res.status(404).json({
        success: false,
        message: 'Exam marks not found'
      });
    }

    // Cannot delete published marks
    if (examMarks.status === 'published') {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete published exam marks'
      });
    }

    await ExamMarks.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: 'Exam marks deleted successfully'
    });

  } catch (error) {
    console.error('❌ Error deleting exam marks:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting exam marks',
      error: error.message
    });
  }
});

// @route   GET /api/exam-marks/stats/:examId
// @desc    Get exam statistics
// @access  Private
router.get('/stats/:examId', auth, async (req, res) => {
  if (req.user.role === ROLES.PARENT) return res.status(403).json({ success: false, message: 'Published results are available in the parent dashboard.' });
  try {
    const { examId } = req.params;

    const match = { exam: new mongoose.Types.ObjectId(examId) };
    if (req.user.role === ROLES.TEACHER) match.student = { $in: await teacherStudentIds(req.user.id) };
    const stats = await ExamMarks.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalStudents: { $sum: 1 },
          averagePercentage: { $avg: '$overallPercentage' },
          highestPercentage: { $max: '$overallPercentage' },
          lowestPercentage: { $min: '$overallPercentage' },
          passedStudents: {
            $sum: { $cond: [{ $eq: ['$isPassed', true] }, 1, 0] }
          },
          failedStudents: {
            $sum: { $cond: [{ $eq: ['$isPassed', false] }, 1, 0] }
          },
          absentStudents: {
            $sum: { $cond: [{ $eq: ['$isPresent', false] }, 1, 0] }
          }
        }
      }
    ]);

    const gradeDistribution = await ExamMarks.aggregate([
      { $match: match },
      { $group: { _id: '$overallGrade', count: { $sum: 1 } } },
      { $sort: { _id: 1 } }
    ]);

    res.json({
      success: true,
      stats: stats[0] || {},
      gradeDistribution
    });

  } catch (error) {
    console.error('❌ Error fetching exam stats:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching exam statistics',
      error: error.message
    });
  }
});

export default router;
