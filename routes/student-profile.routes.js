import express from 'express';
import mongoose from 'mongoose';
import { auth, officeActionAuth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { ROLES, STUDENT_WALLET_ROLES } from '../utils/roles.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import DailyAttendance from '../models/DailyAttendance.js';
import AttendanceSession from '../models/AttendanceSession.js';
import ExamMarks from '../models/ExamMarks.js';
import ClassAttendance from '../models/ClassAttendance.js';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import { notifyNote } from '../utils/notifications.js';
import { staffStudentScope } from '../utils/leaveAccess.js';
import { loadStudentWellness, WELLNESS_ROLES } from '../utils/todayAttendance.js';
import { writeStudentProfiles } from '../utils/studentProfilePdf.js';

import { buildResultReport } from '../utils/resultReport.js';
import { reportSubjectMarks } from '../utils/resultReportData.js';
import { canViewExamRemarks } from '../utils/subjectAccess.js';
import { requireAssignedStudent } from '../utils/teacherStudentScope.js';

const router = express.Router();

const STAFF_VIEW_ROLES = [
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.TEACHER,
  ROLES.PARENT,
  ROLES.OFFICE_STAFF
];

const NOTE_MANAGER_ROLES = [
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.TEACHER
];

const NOTE_EDIT_ROLES = NOTE_MANAGER_ROLES.filter(role => role !== ROLES.TEACHER);

const NOTE_DELETE_ROLES = [
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL
];

const NOTE_CATEGORIES = new Set(['general', 'academic', 'attendance', 'behaviour', 'health', 'hostel']);
const NOTE_VISIBILITY = new Set(['staff', 'management', 'all']);

const ATTENDANCE_STATUSES = ['Present', 'Absent', 'Sick', 'Leave'];

const toStartOfDay = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  date.setHours(0, 0, 0, 0);
  return date;
};

const getDefaultDateRange = () => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // Academic year starting April 1st
  const startYear = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  const start = new Date(startYear, 3, 1);
  start.setHours(0, 0, 0, 0);
  return { start, end: today };
};

const monthKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
const monthLabel = (key) => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
};

const formatStudentInfo = (student) => ({
  id: student._id,
  admissionNo: student.admissionNo,
  fullName: student.fullName,
  dateOfBirth: student.dateOfBirth,
  profilePhoto: student.profilePhoto,
  latestHealth: student.latestHealth,
  age: student.age,
  gender: student.gender,
  bloodGroup: student.bloodGroup,
  contact: {
    phone: student.phone,
    email: student.email,
    address: student.address,
    presentAddress: student.presentAddress,
    permanentAddress: student.permanentAddress,
    guardianPhone: student.guardianPhone,
    guardianEmail: student.guardianEmail
  },
  family: {
    fatherName: student.fatherName,
    motherName: student.motherName,
    occupation: student.occupation
  },
  demographics: {
    nationality: student.nationality,
    religion: student.religion,
    caste: student.caste,
    motherTongue: student.motherTongue
  },
  academic: {
    department: student.department,
    subDepartments: student.subDepartments,
    batches: student.batches,
    admittedToStandard: student.admittedToStandard,
    currentStandard: student.currentStandard,
    dateOfAdmission: student.dateOfAdmission,
    lastSchoolAttended: student.lastSchoolAttended,
    lastStandardStudied: student.lastStandardStudied,
    tcDetails: student.tcDetails
  },
  vedic: {
    shaakha: student.shaakha,
    gothra: student.gothra
  },
  status: student.status,
  remarks: student.remarks,
  createdAt: student.createdAt,
  updatedAt: student.updatedAt
});

const buildAttendanceSummary = (records = [], sessions = []) => {
  if (!records.length) {
    return {
      totalRecords: 0,
      totalSessions: 0,
      presentSessions: 0,
      absentSessions: 0,
      attendancePercentage: 0,
      recent: []
    };
  }

  const sessionOrder = sessions.map(session => session.sessionKey);
  const sessionLabelMap = sessions.reduce((acc, session) => {
    acc[session.sessionKey] = session.displayNames?.english || session.displayNames?.sanskrit || session.sessionKey;
    return acc;
  }, {});

  const totals = records.reduce((acc, record) => {
    const stats = record.statistics || {};
    acc.totalSessions += stats.totalSessions ?? 14;
    acc.presentSessions += stats.presentCount ?? 0;
    acc.absentSessions += stats.absentCount ?? ((stats.totalSessions ?? 14) - (stats.presentCount ?? 0));
    return acc;
  }, { totalSessions: 0, presentSessions: 0, absentSessions: 0 });

  const recent = records.map(record => {
    const stats = record.statistics || {};
    const total = stats.totalSessions ?? 14;
    const present = stats.presentCount ?? 0;
    const percentage = total ? Math.round((present / total) * 100) : 0;

    const sessionKeys = sessionOrder.length ? sessionOrder : Object.keys(record.sessions || {});
    const sessionDetails = sessionKeys.map(key => ({
      key,
      name: sessionLabelMap[key] || key,
      status: record.sessions?.[key]?.status || 'Present',
      notes: record.sessions?.[key]?.notes || ''
    }));

    return {
      id: record._id,
      date: record.attendanceDate,
      presentCount: present,
      totalSessions: total,
      percentage,
      sessions: sessionDetails
    };
  });

  return {
    totalRecords: records.length,
    totalSessions: totals.totalSessions,
    presentSessions: totals.presentSessions,
    absentSessions: totals.absentSessions,
    attendancePercentage: totals.totalSessions ? Math.round((totals.presentSessions / totals.totalSessions) * 100) : 0,
    recent
  };
};

const buildExamSummary = (examMarks = [], includeSubjectMarks = false) => {
  if (!examMarks.length) {
    return {
      totalExams: 0,
      publishedExams: 0,
      averagePercentage: 0,
      passCount: 0,
      failCount: 0,
      recent: []
    };
  }

  const published = examMarks.filter(mark => mark.status === 'published');
  const presentExams = examMarks.filter(mark => mark.isPresent);
  const passCount = presentExams.filter(mark => mark.isPassed).length;
  const averagePercentage = presentExams.length
    ? Math.round(presentExams.reduce((sum, mark) => sum + (mark.overallPercentage || 0), 0) / presentExams.length)
    : 0;

  const recent = examMarks.map(mark => {
    const report = includeSubjectMarks && mark.exam ? buildResultReport(mark.exam, mark) : null;
    return {
      id: mark._id,
      examId: mark.exam?._id,
      examName: mark.exam?.name || 'Exam',
      examType: mark.exam?.examType,
      examDate: mark.exam?.examDate,
      examRemarks: mark.exam?.remarks,
      status: mark.status,
      isPresent: mark.isPresent,
      percentage: report ? report.percentage : mark.overallPercentage,
      grade: mark.overallGrade,
      totalMarks: mark.totalMaxMarks,
      obtainedMarks: mark.totalMarksObtained,
      isPassed: mark.isPassed,
      remarks: mark.remarks,
      ...(report && { subjectMarks: reportSubjectMarks(report.rows), isPublished: report.published })
    };
  });

  return {
    totalExams: examMarks.length,
    publishedExams: published.length,
    averagePercentage,
    passCount,
    failCount: presentExams.length - passCount,
    recent
  };
};

const sanitizeNotes = (notes = []) => {
  const sorted = [...notes].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return sorted.map(note => ({
    id: note._id,
    title: note.title || 'Update',
    content: note.content,
    category: note.category || 'general',
    visibility: note.visibility || 'staff',
    createdBy: {
      id: note.createdBy,
      name: note.createdByName,
      role: note.createdByRole
    },
    createdAt: note.createdAt,
    updatedAt: note.updatedAt
  }));
};

const buildWalletSummary = (student) => {
  const wallet = student.wallet || {};
  const tx = student.walletTransactions || [];
  const sorted = [...tx].sort((a, b) => new Date(b.date) - new Date(a.date));

  return {
    openingBalance: wallet.openingBalance ?? 0,
    totalCredit: wallet.totalCredit ?? 0,
    totalDebit: wallet.totalDebit ?? 0,
    currentBalance: wallet.currentBalance ?? (wallet.openingBalance ?? 0),
    currency: wallet.currency || 'INR',
    recentTransactions: sorted.slice(0, 10).map(t => ({
      id: t._id,
      date: t.date,
      type: t.type,
      amount: t.amount,
      balanceAfter: t.balanceAfter,
      source: t.source,
      creditRemark: t.creditRemark,
      debitRemark: t.debitRemark,
      reference: t.reference,
      createdBy: {
        id: t.createdBy,
        name: t.createdByName,
        role: t.createdByRole
      }
    }))
  };
};

const EXPORT_ROLES = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR];

router.put('/:studentId/photo', auth, permit(...EXPORT_ROLES), async (req, res) => {
  const photo = req.body.photo;
  if (photo !== null && (typeof photo !== 'string' || photo.length > 400000 ||
      !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(photo))) {
    return res.status(400).json({ success: false, message: 'Choose a JPEG or PNG photo under 300 KB' });
  }
  try {
    const result = await Student.updateOne({ _id: req.params.studentId }, { $set: { profilePhoto: photo } });
    if (!result.matchedCount) return res.status(404).json({ success: false, message: 'Student not found' });
    res.json({ success: true });
  } catch { res.status(400).json({ success: false, message: 'Unable to save photo' }); }
});

async function managementNoteScope(user) {
  if ([ROLES.ADMIN, ROLES.PRINCIPAL].includes(user.role)) return () => true;
  if (user.role !== ROLES.COORDINATOR) return () => false;
  const { subDepartments } = await staffStudentScope(user);
  const assigned = new Set(subDepartments.$in.map(String));
  return student => student.subDepartments?.some(branch => assigned.has(String(branch?._id || branch)));
}

const noteIsVisible = (note, role, managementAllowed) => role === ROLES.PARENT
  ? note.visibility === 'all'
  : note.visibility !== 'management' || managementAllowed;

async function loadProfileDocument(student, userRole, canSeeManagement) {
    const studentId = String(student._id);
    const [attendanceRecords, sessions, examMarks, classAttendance, leaves, visits] = await Promise.all([
      DailyAttendance.find({ student: studentId }).sort({ attendanceDate: -1 }).limit(30).lean(),
      AttendanceSession.getInOrder(),
      ExamMarks.find({ student: studentId }).populate('exam', 'name examDate examType status academicYear').sort({ updatedAt: -1 }).limit(10).lean(),
      ClassAttendance.find({ 'attendance.student': studentId, isDeleted: false }).sort({ sessionDate: -1 }).limit(30).populate('subjectClass', 'className subject').populate('conductedBy', 'fullName').lean(),
      LeaveRequest.find({ student: studentId }).select('requestId leaveType startDate endDate status reason').sort({ createdAt: -1 }).lean(),
      VisitRequest.find({ student: studentId }).select('requestId visitType preferredDate approvedDate approvedStartTime approvedEndTime status purpose').sort({ createdAt: -1 }).lean()
    ]);
    return {
      student: formatStudentInfo(student), attendance: buildAttendanceSummary(attendanceRecords, sessions),
      exams: buildExamSummary(examMarks), wallet: buildWalletSummary(student),
      notes: sanitizeNotes((student.notes || []).filter(note => noteIsVisible(note, userRole, canSeeManagement(student)))), healthRecords: student.healthRecords || [],
      classAttendance: classAttendance.map(session => ({ date: session.sessionDate, className: session.subjectClass?.className,
        subject: session.subjectClass?.subject, status: session.attendance.find(a => String(a.student) === studentId)?.status,
        sessionStatus: session.sessionStatus, teacherNotes: session.sessionNotes?.teacherNotes, conductedBy: session.conductedBy?.fullName })),
      leaves, visits
    };
}

router.get('/export/pdf', auth, permit(...EXPORT_ROLES), async (req, res) => {
  try {
    const query = Student.find({}).select('+profilePhoto').populate('department', 'name code')
      .populate('subDepartments', 'name code').populate('batches', 'name code academicYear').sort({ admissionNo: 1 });
    const canSeeManagement = await managementNoteScope(req.user);
    await writeStudentProfiles(res, query.cursor(), student => loadProfileDocument(student, req.user.role, canSeeManagement), 'all-student-profiles.pdf');
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Unable to export profiles' });
    else res.destroy(error);
  }
});

router.get('/:studentId/pdf', auth, permit(...EXPORT_ROLES), async (req, res) => {
  try {
    const student = await Student.findById(req.params.studentId).select('+profilePhoto').populate('department', 'name code')
      .populate('subDepartments', 'name code').populate('batches', 'name code academicYear');
    if (!student) return res.status(404).json({ success: false, message: 'Student not found' });
    const canSeeManagement = await managementNoteScope(req.user);
    await writeStudentProfiles(res, [student], item => loadProfileDocument(item, req.user.role, canSeeManagement), 'student-profile.pdf');
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Unable to export profile' });
    else res.destroy(error);
  }
});

router.post('/:studentId/mark-well', auth, permit(...WELLNESS_ROLES), async (req, res) => {
  try {
    const { studentId } = req.params;
    if (!mongoose.isObjectIdOrHexString(studentId)) return res.status(400).json({ success: false, message: 'Invalid student ID.' });
    const student = await Student.findById(studentId).select('attendanceWellness').lean();
    if (!student) return res.status(404).json({ success: false, message: 'Student not found.' });

    const wellness = await loadStudentWellness(student);
    if (!wellness.isSick || wellness.lastSickMarkedAt.toISOString() !== req.body?.lastSickMarkedAt) {
      return res.status(409).json({ success: false, message: 'The sickness status changed. Refresh the profile before marking well.' });
    }

    const markedWellAt = new Date();
    const result = await Student.updateOne({
      _id: studentId,
      $or: [
        { 'attendanceWellness.resolvedSickMark': { $exists: false } },
        { 'attendanceWellness.resolvedSickMark': { $lt: wellness.lastSickMarkedAt } }
      ]
    }, { $set: { attendanceWellness: {
      resolvedSickMark: wellness.lastSickMarkedAt, markedWellAt, markedWellBy: req.user.id
    } } });
    if (!result.matchedCount) return res.status(409).json({ success: false, message: 'This sickness mark has already been resolved.' });
    const current = { ...student, attendanceWellness: { resolvedSickMark: wellness.lastSickMarkedAt, markedWellAt } };
    res.json({ success: true, data: await loadStudentWellness(current) });
  } catch (error) {
    console.error('Mark student well:', error.message);
    res.status(500).json({ success: false, message: 'Unable to mark student well.' });
  }
});

// GET /api/student-profile/:studentId
router.get('/:studentId', auth, permit(...STAFF_VIEW_ROLES), requireAssignedStudent, async (req, res) => {
  try {
    const { studentId } = req.params;
    const userId = req.user.id;
    const userRole = req.user.role;
    const parentEmail = req.user.email?.toLowerCase().trim();

    // STRICT: For parents, verify they can ONLY access their linked student's profile
    if (userRole === ROLES.PARENT) {
      const parentEmail = req.user.email?.toLowerCase().trim();
      
      // Try to find student ONLY by linkedStudent or guardianEmail (NOT student's own email)
      let student = await Student.findOne({
        _id: studentId,
        linkedStudent: userId
      });

      if (!student && parentEmail) {
        student = await Student.findOne({
          _id: studentId,
          guardianEmail: parentEmail
        });
        
        // SECURITY: Verify this is NOT a student's own email
        if (student && student.email && student.email.toLowerCase().trim() === parentEmail) {
          student = null; // Reject if it's student's own email
        }
      }

      if (!student) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You can only view your own child\'s profile. Only parent emails can access parent portal.'
        });
      }

      // SECURITY CHECK: Double verify the student is linked to this parent
      if (student.linkedStudent && student.linkedStudent.toString() !== userId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. This student is linked to a different parent account.'
        });
      }

      // SECURITY CHECK: Verify guardianEmail matches (if not linked yet)
      if (!student.linkedStudent && parentEmail && student.guardianEmail?.toLowerCase().trim() !== parentEmail) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. Email does not match the parent email in student record.'
        });
      }

      // Ensure student is linked to this parent
      if (!student.linkedStudent || student.linkedStudent.toString() !== userId) {
        student.linkedStudent = userId;
        await student.save();
      }
    }

    // Now fetch the full student data with all relationships
    const student = await Student.findById(studentId)
      .select('+profilePhoto')
      .populate('department', 'name code')
      .populate('subDepartments', 'name code')
      .populate('batches', 'name code academicYear');

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const teacher = userRole === ROLES.TEACHER;
    const examMarksQuery = ExamMarks.find({
      student: studentId, ...(userRole === ROLES.PARENT && { status: 'published' })
    }).populate({
      path: 'exam',
      select: 'name examDate examType status academicYear' + (canViewExamRemarks(userRole) ? ' remarks' : '') +
        (teacher ? ' subjects resultsPublished' : ''),
      ...(teacher && { populate: { path: 'subjects.subject', select: 'name' } })
    }).sort({ updatedAt: -1 }).limit(10);
    if (teacher) examMarksQuery.populate('subjectMarks.subject', 'name');

    const [attendanceRecords, sessions, examMarks, classAttendance, teacherProfiles] = await Promise.all([
      DailyAttendance.find({ student: studentId })
        .sort({ attendanceDate: -1 })
        .limit(30)
        .lean(),
      AttendanceSession.getInOrder(),
      examMarksQuery.lean(),
      // Get class attendance for this student
      ClassAttendance.find({
        'attendance.student': studentId,
        isDeleted: false
      })
        .sort({ sessionDate: -1 })
        .limit(30)
        .populate('subjectClass', 'className subject')
        .populate('conductedBy', 'fullName')
        .lean(),
      Teacher.find({ 'studentAudience.assignedStudents': student._id })
        .select('user').populate('user', 'fullName').lean()
    ]);
    const assignedTeachers = teacherProfiles.map(teacher => teacher.user?.fullName?.trim())
      .filter(Boolean).sort((a, b) => a.localeCompare(b));

    const attendance = buildAttendanceSummary(attendanceRecords, sessions);
    const exams = buildExamSummary(examMarks, teacher);
    const canSeeManagement = await managementNoteScope(req.user);
    const notes = sanitizeNotes((student.notes || []).filter(note => noteIsVisible(note, userRole, canSeeManagement(student))));
    const canManageWallet = STUDENT_WALLET_ROLES.includes(userRole);

    // Process class attendance
    const classAttendanceData = classAttendance.map(session => {
      const studentAttendance = session.attendance.find(a => 
        a.student?.toString() === studentId || a.student?._id?.toString() === studentId
      );
      return {
        _id: session._id,
        date: session.sessionDate,
        className: session.subjectClass?.className || 'Unknown',
        subject: session.subjectClass?.subject || 'Unknown',
        status: studentAttendance?.status || 'absent',
        sessionStatus: session.sessionStatus,
        teacherNotes: session.sessionNotes?.teacherNotes || '',
        conductedBy: session.conductedBy?.fullName || 'Unknown'
      };
    });

    // Calculate class attendance statistics (only for normal classes)
    const normalClasses = classAttendance.filter(s => s.sessionStatus === 'completed');
    let classPresentCount = 0;
    let classAbsentCount = 0;
    normalClasses.forEach(session => {
      const studentAttendance = session.attendance.find(a => 
        a.student?.toString() === studentId || a.student?._id?.toString() === studentId
      );
      if (studentAttendance) {
        if (studentAttendance.status === 'present' || studentAttendance.status === 'late') {
          classPresentCount++;
        } else if (studentAttendance.status === 'absent') {
          classAbsentCount++;
        }
      }
    });
    const classAttendancePercentage = normalClasses.length > 0 
      ? Math.round((classPresentCount / normalClasses.length) * 100) 
      : 0;

    res.json({
      success: true,
      data: {
        student: formatStudentInfo(student),
        assignedTeachers,
        wellness: WELLNESS_ROLES.includes(userRole) ? await loadStudentWellness(student) : undefined,
        attendance,
        classAttendance: {
          records: classAttendanceData,
          statistics: {
            totalClasses: normalClasses.length,
            present: classPresentCount,
            absent: classAbsentCount,
            attendancePercentage: classAttendancePercentage
          }
        },
        exams,
        ...(canManageWallet && { wallet: buildWalletSummary(student) }),
        notes: {
          items: notes,
          total: notes.length,
          latestUpdate: notes[0]?.createdAt || null
        },
        permissions: {
          canManageWallet,
          canAddNotes: NOTE_MANAGER_ROLES.includes(req.user.role),
          canEditNotes: NOTE_EDIT_ROLES.includes(req.user.role),
          canDeleteNotes: NOTE_DELETE_ROLES.includes(req.user.role)
        }
      }
    });
  } catch (error) {
    console.error('❌ Error loading student profile:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load student profile',
      error: error.message
    });
  }
});

// GET /api/student-profile/:studentId/attendance-report
router.get('/:studentId/attendance-report', auth, permit(...STAFF_VIEW_ROLES), requireAssignedStudent, async (req, res) => {
  try {
    const { studentId } = req.params;
    const { from, to } = req.query;

    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid student id'
      });
    }

    const { start: defaultStart, end: defaultEnd } = getDefaultDateRange();
    const fromDate = from ? toStartOfDay(from) : defaultStart;
    const toDate = to ? toStartOfDay(to) : defaultEnd;

    if (!fromDate || !toDate) {
      return res.status(400).json({
        success: false,
        message: 'Invalid date range'
      });
    }

    if (fromDate > toDate) {
      return res.status(400).json({
        success: false,
        message: 'From date cannot be after To date'
      });
    }

    const student = await Student.findById(studentId)
      .select('fullName admissionNo rollNo department batches subDepartments')
      .populate('department', 'name code')
      .populate('batches', 'name code academicYear')
      .populate('subDepartments', 'name code');

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const [sessions, attendanceRecords] = await Promise.all([
      AttendanceSession.getInOrder(),
      DailyAttendance.find({
        student: studentId,
        attendanceDate: { $gte: fromDate, $lte: toDate },
        isActive: true
      }).sort({ attendanceDate: 1 }).lean()
    ]);

    const sessionMeta = sessions.map(session => ({
      key: session.sessionKey,
      name: session.displayNames?.english || session.sessionKey,
      category: session.category,
      order: session.displayOrder
    }));

    const sessionTotals = sessionMeta.reduce((acc, session) => {
      acc[session.key] = {
        totals: { Present: 0, Absent: 0, Sick: 0, Leave: 0, total: 0 },
        monthly: {}
      };
      return acc;
    }, {});

    const overallMonthly = {};
    const monthsSet = new Set();
    let totalDays = 0;

    for (const record of attendanceRecords) {
      const date = new Date(record.attendanceDate);
      const mKey = monthKey(date);
      monthsSet.add(mKey);
      totalDays += 1;

      sessionMeta.forEach(session => {
        const status = record.sessions?.[session.key]?.status || 'Present';
        const target = sessionTotals[session.key];
        if (!target.monthly[mKey]) {
          target.monthly[mKey] = { Present: 0, Absent: 0, Sick: 0, Leave: 0, total: 0 };
        }
        if (!overallMonthly[mKey]) {
          overallMonthly[mKey] = { Present: 0, Absent: 0, Sick: 0, Leave: 0, total: 0 };
        }

        const incrementStatus = ATTENDANCE_STATUSES.includes(status) ? status : 'Present';
        target.monthly[mKey][incrementStatus] += 1;
        target.monthly[mKey].total += 1;
        target.totals[incrementStatus] += 1;
        target.totals.total += 1;

        overallMonthly[mKey][incrementStatus] += 1;
        overallMonthly[mKey].total += 1;
      });
    }

    const months = Array.from(monthsSet).sort();

    res.json({
      success: true,
      data: {
        student: {
          id: student._id,
          name: student.fullName,
          admissionNo: student.admissionNo,
          rollNo: student.rollNo,
          department: student.department,
          batches: student.batches,
          subDepartments: student.subDepartments
        },
        dateRange: {
          from: fromDate,
          to: toDate,
          totalDays
        },
        sessions: sessionMeta,
        months: months.map(key => ({ key, label: monthLabel(key) })),
        perSession: sessionTotals,
        overallMonthly
      }
    });
  } catch (error) {
    console.error('❌ Error building attendance report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to build attendance report',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// POST /api/student-profile/:studentId/notes
router.post('/:studentId/notes', auth, permit(...NOTE_MANAGER_ROLES), requireAssignedStudent, async (req, res) => {
  try {
    const { studentId } = req.params;
    const { title, content, category = 'general', visibility = 'staff' } = req.body;

    if (!content || !content.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Note content is required'
      });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const note = {
      _id: new mongoose.Types.ObjectId(),
      title: title?.trim() || 'Update',
      content: content.trim(),
      category: NOTE_CATEGORIES.has(category) ? category : 'general',
      visibility: NOTE_VISIBILITY.has(visibility) ? visibility : 'staff',
      createdBy: req.user.id,
      createdByName: req.user.fullName,
      createdByRole: req.user.role,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await Student.updateOne({ _id: student._id }, {
      $push: { notes: { $each: [note], $position: 0 } },
      $set: { updatedAt: note.createdAt }
    }, { runValidators: true }).orFail();
    await notifyNote(student, note, 'added', req.user.id);

    res.status(201).json({
      success: true,
      message: 'Note added successfully',
      note: sanitizeNotes([note])[0]
    });
  } catch (error) {
    console.error('❌ Error adding student note:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add note',
      error: error.message
    });
  }
});

// POST /api/student-profile/:studentId/wallet/transactions
router.post('/:studentId/wallet/transactions', officeActionAuth, permit(...STUDENT_WALLET_ROLES), async (req, res) => {
  try {
    const { studentId } = req.params;
    const { type, amount, source, creditRemark, debitRemark, reference } = req.body;

    if (!type || !['credit', 'debit'].includes(type)) {
      return res.status(400).json({
        success: false,
        message: 'Transaction type must be credit or debit'
      });
    }

    if (amount === undefined || isNaN(amount) || Number(amount) <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be a positive number'
      });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    if (!student.wallet) {
      student.wallet = {
        openingBalance: 0,
        totalCredit: 0,
        totalDebit: 0,
        currentBalance: 0,
        currency: 'INR'
      };
    }

    const currentBalance = student.wallet.currentBalance ?? 0;
    const numericAmount = Number(amount);
    let newBalance = currentBalance;

    if (type === 'credit') {
      newBalance += numericAmount;
      student.wallet.totalCredit = (student.wallet.totalCredit ?? 0) + numericAmount;
    } else {
      newBalance -= numericAmount;
      student.wallet.totalDebit = (student.wallet.totalDebit ?? 0) + numericAmount;
    }

    student.wallet.currentBalance = newBalance;

    const tx = {
      _id: new mongoose.Types.ObjectId(),
      date: new Date(),
      type,
      amount: numericAmount,
      balanceAfter: newBalance,
      source: source?.trim() || undefined,
      creditRemark: type === 'credit' ? (creditRemark || debitRemark || '').trim() || undefined : undefined,
      debitRemark: type === 'debit' ? (debitRemark || creditRemark || '').trim() || undefined : undefined,
      reference: reference?.trim() || undefined,
      createdBy: req.user.id,
      createdByName: req.user.fullName,
      createdByRole: req.user.role
    };

    student.walletTransactions.push(tx);
    await student.save();

    res.status(201).json({
      success: true,
      message: 'Transaction recorded successfully',
      wallet: buildWalletSummary(student)
    });
  } catch (error) {
    console.error('❌ Error adding wallet transaction:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add transaction',
      error: error.message
    });
  }
});

// PUT /api/student-profile/:studentId/wallet/transactions/:txId
// Edit wallet transaction remarks, source and reference
router.put('/:studentId/wallet/transactions/:txId', officeActionAuth, permit(...STUDENT_WALLET_ROLES), async (req, res) => {
  try {
    const { studentId, txId } = req.params;
    const { source, remark, reference } = req.body;

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const tx = student.walletTransactions.id(txId);
    if (!tx) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    if (source !== undefined) {
      tx.source = source?.trim() || undefined;
    }

    if (remark !== undefined) {
      if (tx.type === 'credit') {
        tx.creditRemark = remark?.trim() || undefined;
      } else {
        tx.debitRemark = remark?.trim() || undefined;
      }
    }

    if (reference !== undefined) {
      tx.reference = reference?.trim() || undefined;
    }

    await student.save();

    res.json({
      success: true,
      message: 'Transaction updated successfully'
    });
  } catch (error) {
    console.error('❌ Error updating wallet transaction:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update transaction',
      error: error.message
    });
  }
});

// PUT /api/student-profile/:studentId/notes/:noteId
router.put('/:studentId/notes/:noteId', auth, permit(...NOTE_EDIT_ROLES), async (req, res) => {
  try {
    const { studentId, noteId } = req.params;
    const { title, content, category, visibility } = req.body;

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const note = student.notes.id(noteId);
    if (!note) {
      return res.status(404).json({
        success: false,
        message: 'Note not found'
      });
    }

    if (note.visibility === 'management' && !(await managementNoteScope(req.user))(student)) {
      return res.status(404).json({ success: false, message: 'Note not found' });
    }
    if (title !== undefined) note.title = title.trim();
    if (content !== undefined) note.content = content.trim();
    if (category !== undefined && NOTE_CATEGORIES.has(category)) note.category = category;
    if (visibility !== undefined && NOTE_VISIBILITY.has(visibility)) note.visibility = visibility;
    note.updatedAt = new Date();

    await student.save();
    await notifyNote(student, note, 'updated', req.user.id);

    res.json({
      success: true,
      message: 'Note updated successfully',
      note: sanitizeNotes([note])[0]
    });
  } catch (error) {
    console.error('❌ Error updating student note:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update note',
      error: error.message
    });
  }
});

// DELETE /api/student-profile/:studentId/notes/:noteId
router.delete('/:studentId/notes/:noteId', auth, permit(...NOTE_DELETE_ROLES), async (req, res) => {
  try {
    const { studentId, noteId } = req.params;

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const note = student.notes.id(noteId);
    if (!note) {
      return res.status(404).json({
        success: false,
        message: 'Note not found'
      });
    }

    note.remove();
    await student.save();

    res.json({
      success: true,
      message: 'Note deleted successfully'
    });
  } catch (error) {
    console.error('❌ Error deleting student note:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete note',
      error: error.message
    });
  }
});

export default router;
