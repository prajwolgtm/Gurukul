import express from 'express';
import { auth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import { getCurrentAcademicYear, getAcademicYearFromDate } from '../utils/academicYear.js';
import Exam from '../models/Exam.js';
import ExamResult from '../models/ExamResult.js';
import ExamMarks from '../models/ExamMarks.js';
import Student from '../models/Student.js';
import User from '../models/User.js';
import SubjectClass from '../models/SubjectClass.js';
import ClassAttendance from '../models/ClassAttendance.js';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Department from '../models/Department.js';
import SubDepartment from '../models/SubDepartment.js';

import { assignedClassFilter, teacherStudentIds } from '../utils/teacherStudentScope.js';

import { canEnterSubjectMarks, examMarksAudience } from '../utils/subjectAccess.js';
import { buildExamStudentQuery } from '../utils/studentAudience.js';
import { loadReportEntries } from '../utils/resultReportData.js';
import { buildResultReport, isResultPublished, referenceId, resultPublicationDate } from '../utils/resultReport.js';

const router = express.Router();

async function getPendingMarks(exams, teacherId) {
  const entries = await Promise.all(exams.filter(exam =>
    !exam.resultsPublished && ['scheduled', 'ongoing', 'completed'].includes(exam.status)
  ).map(async exam => {
    const editable = exam.subjects.filter(subject => subject.subject && canEnterSubjectMarks(subject, teacherId));
    if (!editable.length) return [];
    const students = await Student.find(await examMarksAudience(exam))
      .select('fullName admissionNo').sort({ fullName: 1 }).lean();
    const query = { exam: exam._id, student: { $in: students.map(student => student._id) } };
    const [marks, results] = await Promise.all([
      ExamMarks.find(query).lean(),
      ExamResult.find({ ...query, isDeleted: { $ne: true } }).select('student isPublished result.isPublished').lean()
    ]);
    const published = new Set(results.filter(entry => isResultPublished(exam, entry)).map(entry => String(entry.student)));
    const marksByStudent = new Map(marks.map(entry => [String(entry.student), entry]));
    return editable.map(config => {
      const subjectId = referenceId(config.subject);
      const pending = students.filter(student => {
        if (published.has(String(student._id))) return false;
        const entry = marksByStudent.get(String(student._id));
        if (!entry) return true;
        if (isResultPublished(exam, entry)) return false;
        const mark = entry.subjectMarks.find(row => referenceId(row.subject) === subjectId);
        if (!mark) return true;
        return buildResultReport({ subjects: [config] }, { subjectMarks: [mark] }).rows[0].status === 'Pending';
      });
      return {
        examId: exam._id, examName: exam.name, subjectId,
        subjectName: config.subject?.name || config.subjectName || 'Subject',
        students: pending
      };
    }).filter(entry => entry.students.length);
  }));
  return entries.flat();
}

// @route   GET /api/dashboard/summary
// @desc    Get comprehensive dashboard summary filtered by academic year
// @access  Private
router.get('/summary', auth, async (req, res) => {
  try {
    console.log('📊 Dashboard summary route called');
    const { academicYear } = req.query;
    const userRole = req.user.role;
    const userId = req.user.id;
    const teacher = userRole === ROLES.TEACHER;
    const assignedIds = teacher ? await teacherStudentIds(userId) : [];
    const roster = teacher ? { _id: { $in: assignedIds } } : {};
    const studentRecords = teacher ? { student: { $in: assignedIds } } : {};
    
    // Use provided academic year or default to current
    const selectedYear = academicYear && academicYear !== 'all' 
      ? academicYear 
      : getCurrentAcademicYear();
    
    console.log('📊 Selected academic year:', selectedYear);

    // Build base query for exams
    // Exam model has academicYear as direct field (not in academicInfo)
    // Also check if examDate falls within the academic year if academicYear is missing
    const examQuery = Exam.find(teacher ? { isDeleted: { $ne: true } } : {});
    if (teacher) examQuery.populate('subjects.subject', 'name');
    const allExams = await examQuery;
    
    // Filter exams by academic year (either from academicYear field or derived from examDate)
    let exams = allExams.filter(exam => {
      if (exam.academicYear) {
        return exam.academicYear === selectedYear;
      }
      // If no academicYear field, derive from examDate
      if (exam.examDate) {
        const examYear = getAcademicYearFromDate(exam.examDate);
        return examYear === selectedYear;
      }
      return false;
    });
    const yearExams = exams;
    if (teacher) {
      const matches = assignedIds.length ? await Promise.all(exams.map(exam =>
        Student.exists({ $and: [roster, buildExamStudentQuery(exam)] })
      )) : [];
      exams = exams.filter((_, index) => matches[index]);
    }
    const examIds = exams.map(e => e._id);

    // Exam Statistics
    const examStats = {
      total: exams.length,
      completed: exams.filter(e => e.status === 'completed' || e.status === 'results-published').length,
      ongoing: exams.filter(e => e.status === 'ongoing').length,
      scheduled: exams.filter(e => e.status === 'scheduled').length,
      draft: exams.filter(e => e.status === 'draft').length
    };

    const activeRoster = { ...roster, isActive: true, status: 'active' };
    const [studentsByDept, graduatedStudents, branchCounts, pendingMarks] = await Promise.all([
      Student.aggregate([
        { $match: activeRoster },
        { $group: { _id: { $ifNull: ['$department', null] }, count: { $sum: 1 } } },
        { $lookup: { from: 'departments', localField: '_id', foreignField: '_id', as: 'deptInfo' } },
        { $unwind: { path: '$deptInfo', preserveNullAndEmptyArrays: true } },
        { $project: { department: '$deptInfo.name', count: 1 } }
      ]),
      Student.countDocuments({ ...roster, status: 'graduated' }),
      Student.aggregate([
        { $match: activeRoster },
        { $project: {
          department: { $ifNull: ['$department', null] },
          branches: { $setUnion: [{ $ifNull: ['$subDepartments', []] }, []] }
        } },
        { $unwind: { path: '$branches', preserveNullAndEmptyArrays: true } },
        { $group: { _id: { department: '$department', branch: { $ifNull: ['$branches', null] } }, count: { $sum: 1 } } },
        { $lookup: { from: 'subdepartments', localField: '_id.branch', foreignField: '_id', as: 'info' } },
        { $project: { count: 1, name: { $arrayElemAt: ['$info.name', 0] } } },
        { $sort: { count: -1, name: 1 } }
      ]),
      teacher ? getPendingMarks(yearExams, userId) : []
    ]);
    const branchesByDepartment = new Map();
    for (const branch of branchCounts) {
      const key = String(branch._id.department);
      const branches = branchesByDepartment.get(key) || [];
      branches.push({ id: branch._id.branch, name: branch.name, count: branch.count });
      branchesByDepartment.set(key, branches);
    }
    for (const department of studentsByDept) {
      department.shakhas = branchesByDepartment.get(String(department._id)) || [];
    }
    const activeStudents = studentsByDept.reduce((total, row) => total + row.count, 0);
    const totalStudents = teacher ? await Student.countDocuments(roster) : activeStudents + graduatedStudents;

    // Class Statistics (filtered by academic year)
    const classQuery = {
      'academicInfo.academicYear': selectedYear,
      ...(teacher && { ...assignedClassFilter(userId), isDeleted: { $ne: true } })
    };
    
    // Note: SubjectClass uses academicInfo.academicYear, Exam uses academicYear directly
    const totalClasses = await SubjectClass.countDocuments(classQuery);
    const activeClasses = await SubjectClass.countDocuments({
      ...classQuery,
      status: 'active'
    });

    const assignedClassIds = teacher ? await SubjectClass.distinct('_id', classQuery) : [];

    // Attendance Statistics (for the academic year)
    const attendanceStats = await ClassAttendance.aggregate([
      {
        $match: {
          'academicInfo.academicYear': selectedYear
        }
      },
      ...(teacher ? [
        { $match: { subjectClass: { $in: assignedClassIds }, 'attendance.student': { $in: assignedIds }, isDeleted: { $ne: true }, sessionStatus: 'completed' } },
        { $set: { attendance: { $filter: {
          input: { $ifNull: ['$attendance', []] },
          as: 'row', cond: { $in: ['$$row.student', assignedIds] }
        } } } }
      ] : []),
      {
        $group: {
          _id: null,
          totalSessions: { $sum: 1 },
          totalPresent: { 
            $sum: { 
              $size: { 
                $filter: { 
                  input: '$attendance', 
                  as: 'att', 
                  cond: { $eq: ['$$att.status', 'present'] } 
                } 
              } 
            } 
          },
          totalAbsent: { 
            $sum: { 
              $size: { 
                $filter: { 
                  input: '$attendance', 
                  as: 'att', 
                  cond: { $eq: ['$$att.status', 'absent'] } 
                } 
              } 
            } 
          }
        }
      }
    ]);

    const attendance = attendanceStats[0] || {
      totalSessions: 0,
      totalPresent: 0,
      totalAbsent: 0
    };

    const attendanceRate = (attendance.totalPresent + attendance.totalAbsent) > 0
      ? Math.round((attendance.totalPresent / (attendance.totalPresent + attendance.totalAbsent)) * 100)
      : 0;

    // Request Statistics (filtered by academic year based on request dates)
    let leaveQuery = {};
    let visitQuery = {};

    // Role-based filtering for requests
    if (userRole === ROLES.PARENT) {
      leaveQuery.requestedBy = userId;
      visitQuery.requestedBy = userId;
    } else if (userRole === ROLES.COORDINATOR) {
      // Coordinator can see requests for students in their sub-departments
      const subDepartments = await SubDepartment.find({ coordinator: userId }).select('_id');
      if (subDepartments.length > 0) {
        const subDeptIds = subDepartments.map(sd => sd._id);
        const students = await Student.find({ subDepartments: { $in: subDeptIds } }).select('_id');
        const studentIds = students.map(s => s._id);
        leaveQuery.student = { $in: studentIds };
        visitQuery.$or = [
          { student: { $in: studentIds } },
          { personToMeet: userId }
        ];
      } else {
        // No sub-departments assigned, only direct meetings
        leaveQuery.student = { $in: [] };
        visitQuery.personToMeet = userId;
      }
    } else if (userRole === ROLES.HOD) {
      const department = await Department.findOne({ hod: userId });
      if (department) {
        const students = await Student.find({ department: department._id }).select('_id');
        leaveQuery.student = { $in: students.map(s => s._id) };
        visitQuery.$or = [
          { student: { $in: students.map(s => s._id) } },
          { personToMeet: userId }
        ];
      }
    } else if (teacher) {
      leaveQuery = studentRecords;
      visitQuery = studentRecords;
    }

    // Get all requests first, then filter by academic year
    const allLeaveRequests = await LeaveRequest.find(leaveQuery);
    const allVisitRequests = await VisitRequest.find(visitQuery);

    // Filter by academic year based on dates
    const leaveRequests = allLeaveRequests.filter(req => {
      const reqYear = getAcademicYearFromDate(req.startDate);
      return reqYear === selectedYear;
    });

    const visitRequests = allVisitRequests.filter(req => {
      const reqYear = getAcademicYearFromDate(req.preferredDate);
      return reqYear === selectedYear;
    });

    const requestStats = {
      leave: {
        total: leaveRequests.length,
        pending: leaveRequests.filter(r => r.status === 'pending').length,
        approved: leaveRequests.filter(r => r.status === 'approved').length,
        rejected: leaveRequests.filter(r => r.status === 'rejected').length
      },
      visit: {
        total: visitRequests.length,
        pending: visitRequests.filter(r => r.status === 'pending').length,
        approved: visitRequests.filter(r => r.status === 'approved').length,
        rejected: visitRequests.filter(r => r.status === 'rejected').length
      }
    };

    // Teacher Statistics
    const teacherQuery = { 
      role: ROLES.TEACHER,
      accountStatus: 'verified',
      isActive: true
    };
    const totalTeachers = teacher ? undefined : await User.countDocuments(teacherQuery);

    // Recent Activity
    const recentExams = await Exam.find({ _id: { $in: examIds } })
      .populate('subjects.subject', 'name code')
      .sort({ createdAt: -1 })
      .limit(5)
      .select('name examName subject subjects examType examDate status academicYear');

    const recentResults = teacher ? (await loadReportEntries({ ...studentRecords, exam: { $in: examIds } }, true))
      .sort((a, b) => new Date(resultPublicationDate(b.exam, b) || b.exam.examDate || 0) -
        new Date(resultPublicationDate(a.exam, a) || a.exam.examDate || 0))
      .slice(0, 5)
      .map(entry => ({
        id: entry._id, studentName: entry.student.fullName,
        examName: entry.exam.name || entry.exam.examName,
        percentage: buildResultReport(entry.exam, entry).percentage
      }))
      : (await ExamResult.find({ exam: { $in: examIds }, 'result.isPublished': true })
        .populate('exam', 'examName subject')
        .populate('student', 'personalInfo.fullName studentId')
        .sort({ 'result.publishedAt': -1 })
        .limit(5)).map(result => ({
          id: result._id, studentName: result.student?.personalInfo?.fullName,
          examName: result.exam?.examName, subject: result.exam?.subject, percentage: result.result?.finalPercentage
        }));

    // Subject Performance
    const subjectStats = await ExamResult.aggregate([
      { $match: { ...studentRecords, exam: { $in: examIds }, 'attendance.status': 'present' } },
      { $lookup: { from: 'exams', localField: 'exam', foreignField: '_id', as: 'examInfo' } },
      { $unwind: '$examInfo' },
      {
        $group: {
          _id: '$examInfo.subject',
          totalStudents: { $sum: 1 },
          averagePercentage: { $avg: '$result.finalPercentage' },
          passedStudents: { $sum: { $cond: ['$result.isPass', 1, 0] } }
        }
      },
      {
        $addFields: {
          passPercentage: { $multiply: [{ $divide: ['$passedStudents', '$totalStudents'] }, 100] }
        }
      },
      { $sort: { averagePercentage: -1 } },
      { $limit: 5 }
    ]);

    // Log the student statistics before creating dashboard object
    console.log('📊 Creating dashboard with student stats:', {
      activeStudents,
      graduatedStudents,
      totalStudents
    });

    const dashboard = {
      academicYear: selectedYear,
      ...(teacher && { pendingMarks }),
      statistics: {
        exams: examStats,
        students: {
          total: totalStudents,
          active: activeStudents,
          graduated: graduatedStudents,
          byDepartment: studentsByDept
        },
        classes: {
          total: totalClasses,
          active: activeClasses
        },
        attendance: {
          totalSessions: attendance.totalSessions,
          present: attendance.totalPresent,
          absent: attendance.totalAbsent,
          rate: attendanceRate
        },
        requests: requestStats,
        teachers: {
          total: totalTeachers
        }
      },
      recentActivity: {
        exams: recentExams.map(exam => ({
          id: exam._id,
          name: exam.name || exam.examName || 'Unnamed Exam',
          subject: exam.subjects && exam.subjects.length > 0 
            ? exam.subjects.map(s => s.subject?.name || s.subject || 'N/A').join(', ')
            : exam.subject || 'N/A',
          status: exam.status || 'draft',
          startDate: exam.examDate || exam.schedule?.startDate
        })),
        results: recentResults
      },
      subjectPerformance: subjectStats.map(stat => ({
        subject: stat._id,
        totalStudents: stat.totalStudents,
        averagePercentage: Math.round(stat.averagePercentage || 0),
        passPercentage: Math.round(stat.passPercentage || 0)
      }))
    };

    console.log('📊 Sending dashboard response. Student stats:', dashboard.statistics.students);
    
    res.json({
      success: true,
      message: 'Dashboard data loaded successfully',
      data: dashboard
    });

  } catch (error) {
    console.error('Error loading dashboard:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load dashboard data',
      error: error.message
    });
  }
});

export default router;
