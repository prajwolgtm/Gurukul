import express from 'express';
import mongoose from 'mongoose';
import { auth } from '../middleware/auth.js';
import { permit, requireAccessLevel } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import Exam from '../models/Exam.js';
import ExamGroup from '../models/ExamGroup.js';
import ExamResult from '../models/ExamResult.js';
import ExamMarks from '../models/ExamMarks.js';
import Student from '../models/Student.js';
import Subject from '../models/Subject.js';
import { generateSubjectMarksheet, generateStudentMarksheet, generateCompleteExamReport, generateExamResultCards } from '../utils/resultPdf.js';
import { buildReportExamQuery, buildResultReport } from '../utils/resultReport.js';
import { loadReportEntries, examReportResponse } from '../utils/resultReportData.js';
import { sendReportPdf } from '../utils/sendReportPdf.js';

import { requireAssignedStudent, teacherStudentIds } from '../utils/teacherStudentScope.js';

const router = express.Router();
const hasTeacherExamAccess = (exam, userId) => {
  const id = userId.toString();
  return exam.createdBy?._id?.toString() === id || exam.createdBy?.toString() === id ||
    exam.invigilators?.some(teacher => (teacher?._id || teacher).toString() === id) ||
    exam.subjects?.some(subject => subject.teacherAccess?.some(link => (link.teacher?._id || link.teacher).toString() === id));
};

// ==================== EXAM REPORTING APIS ====================

// 📊 GET /api/exam-reports/exam/:examId - Complete exam report
router.get('/exam/:examId', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const exam = await Exam.findOne(buildReportExamQuery({ examId: req.params.examId }))
      .populate('subjects.subject', 'name code');
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });
    if ([ROLES.TEACHER, ROLES.HOD].includes(req.user.role) && !hasTeacherExamAccess(exam, req.user.id)) {
      return res.status(403).json({ success: false, message: 'You do not have access to this exam report.' });
    }
    const roster = req.user.role === ROLES.TEACHER ? { student: { $in: await teacherStudentIds(req.user.id) } } : {};
    if (roster.student) {
      const assigned = new Set(roster.student.$in.map(String));
      exam.customStudents = exam.customStudents.filter(student => assigned.has(String(student)));
    }
    const entries = await loadReportEntries({ exam: exam._id, ...roster });
    res.json({ success: true, data: examReportResponse(exam, entries, req.query.format === 'detailed') });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to generate exam report', error: error.message });
  }
});

// Publish the completed report cards for this exam without publishing pending marks.
router.put('/exam/:examId/publish', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL), async (req, res) => {
  try {
    const exam = await Exam.findOne(buildReportExamQuery({ examId: req.params.examId })).populate('subjects.subject', 'name code');
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });

    const marks = await ExamMarks.find({ exam: exam._id, status: { $ne: 'published' }, isPublished: { $ne: true } }).lean();
    const ready = marks.filter(entry => {
      const report = buildResultReport(exam, entry);
      return !report.published && (report.status === 'Absent' || (report.complete && report.rows.every(row => row.status !== 'Pending')));
    });
    const publishedAt = new Date();
    const published = ready.length ? await ExamMarks.bulkWrite(ready.map(entry => ({
      updateOne: {
        filter: { _id: entry._id, updatedAt: entry.updatedAt ?? null, status: { $ne: 'published' } },
        update: { $set: { status: 'published', publishedAt } }
      }
    }))) : null;
    res.json({ success: true, publishedCount: published?.modifiedCount || 0 });
  } catch (error) {
    console.error('Error publishing exam results:', error);
    res.status(500).json({ success: false, message: 'Failed to publish results' });
  }
});

// 👤 GET /api/exam-reports/student/:studentId - Student performance report
router.get('/student/:studentId', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.STUDENT, ROLES.OFFICE_STAFF), requireAssignedStudent, async (req, res) => {
  try {
    const { academicYear, subject, examType, includeUnpublished = 'false' } = req.query;

    // Access control
    if (req.user.role === ROLES.STUDENT && req.user.linkedStudent?.toString() !== req.params.studentId) {
      return res.status(403).json({
        success: false,
        message: 'Students can only view their own reports'
      });
    }

    // Get student details
    const student = await Student.findOne({
      _id: req.params.studentId,
      isDeleted: false
    }).populate('academicInfo.department academicInfo.subDepartments.subDepartment academicInfo.batches.batch');

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    // Build results query
    let resultsQuery = { student: req.params.studentId, isDeleted: false };
    
    // Filter by published results for students and parents
    if (req.user.role === ROLES.STUDENT) {
      resultsQuery['result.isPublished'] = true;
    } else if (includeUnpublished !== 'true') {
      resultsQuery['result.isPublished'] = true;
    }

    // Add additional filters
    if (academicYear || subject || examType) {
      const examFilters = {};
      if (academicYear) examFilters['academicInfo.academicYear'] = academicYear;
      if (subject) examFilters.subject = new RegExp(subject, 'i');
      if (examType) examFilters.examType = examType;

      const matchingExams = await Exam.find(examFilters).select('_id');
      resultsQuery.exam = { $in: matchingExams.map(e => e._id) };
    }

    const results = await ExamResult.find(resultsQuery)
      .populate('exam', 'examName subject examType schedule academicInfo totalMarks')
      .populate('examGroup', 'groupName')
      .sort({ 'exam.schedule.startDate': -1 });

    // Calculate overall statistics
    const presentResults = results.filter(r => r.attendance.status === 'present');
    const totalExams = presentResults.length;
    const passedExams = presentResults.filter(r => r.result.isPass).length;
    const failedExams = totalExams - passedExams;

    const averagePercentage = totalExams > 0 ? 
      presentResults.reduce((sum, r) => sum + r.result.finalPercentage, 0) / totalExams : 0;

    const highestPercentage = totalExams > 0 ? 
      Math.max(...presentResults.map(r => r.result.finalPercentage)) : 0;

    const lowestPercentage = totalExams > 0 ? 
      Math.min(...presentResults.map(r => r.result.finalPercentage)) : 0;

    // Subject-wise performance
    const subjectPerformance = presentResults.reduce((acc, result) => {
      const subject = result.exam.subject;
      if (!acc[subject]) {
        acc[subject] = {
          subject,
          totalExams: 0,
          passedExams: 0,
          averagePercentage: 0,
          totalMarks: 0
        };
      }
      
      acc[subject].totalExams++;
      if (result.result.isPass) acc[subject].passedExams++;
      acc[subject].totalMarks += result.result.finalPercentage;
      
      return acc;
    }, {});

    // Calculate averages for each subject
    Object.values(subjectPerformance).forEach(subject => {
      subject.averagePercentage = Math.round(subject.totalMarks / subject.totalExams);
      subject.passPercentage = Math.round((subject.passedExams / subject.totalExams) * 100);
      delete subject.totalMarks;
    });

    // Grade distribution
    const gradeDistribution = presentResults.reduce((acc, result) => {
      if (result.result.grade) {
        acc[result.result.grade] = (acc[result.result.grade] || 0) + 1;
      }
      return acc;
    }, {});

    // Performance trend (last 10 exams)
    const recentResults = presentResults.slice(0, 10);
    const trend = recentResults.map(result => ({
      examName: result.exam.examName,
      subject: result.exam.subject,
      date: result.exam.schedule.startDate,
      percentage: result.result.finalPercentage,
      grade: result.result.grade,
      status: result.result.status
    }));

    const report = {
      student: {
        id: student._id,
        name: student.personalInfo.fullName,
        studentId: student.studentId,
        department: student.academicInfo.department?.name,
        academicYear: student.academicInfo.academicYear
      },
      overview: {
        totalExams,
        passedExams,
        failedExams,
        passPercentage: totalExams > 0 ? Math.round((passedExams / totalExams) * 100) : 0,
        averagePercentage: Math.round(averagePercentage),
        highestPercentage: Math.round(highestPercentage),
        lowestPercentage: Math.round(lowestPercentage),
        gradeDistribution
      },
      subjectPerformance: Object.values(subjectPerformance),
      trend,
      examResults: results.map(result => ({
        examId: result.exam._id,
        examName: result.exam.examName,
        subject: result.exam.subject,
        examType: result.exam.examType,
        date: result.exam.schedule.startDate,
        group: result.examGroup.groupName,
        attendance: result.attendance.status,
        marks: {
          obtained: result.result.finalMarks,
          total: result.marks.totalMaxMarks,
          percentage: result.result.finalPercentage
        },
        grade: result.result.grade,
        status: result.result.status,
        isPass: result.result.isPass,
        rank: result.result.position
      }))
    };

    res.json({
      success: true,
      message: 'Student report generated successfully',
      data: report
    });
  } catch (error) {
    console.error('Error generating student report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate student report',
      error: error.message
    });
  }
});

// 📈 GET /api/exam-reports/comparative - Comparative analysis report
router.get('/comparative', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const { 
      academicYear, 
      subject, 
      examType,
      compareBy = 'department', // 'department', 'subdepartment', 'batch', 'group'
      limit = 50 
    } = req.query;

    // Build exam query
    let examQuery = { isDeleted: false, status: { $in: ['completed', 'results-published'] } };
    if (academicYear) examQuery['academicInfo.academicYear'] = academicYear;
    if (subject) examQuery.subject = new RegExp(subject, 'i');
    if (examType) examQuery.examType = examType;

    const exams = await Exam.find(examQuery).select('_id examName subject');

    if (exams.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No exams found matching the criteria'
      });
    }

    const examIds = exams.map(e => e._id);

    // Get all results for these exams
    const results = await ExamResult.find({
      exam: { $in: examIds },
      'attendance.status': 'present',
      isDeleted: false
    })
    .populate('student', 'personalInfo.fullName studentId academicInfo')
    .populate('examGroup', 'groupName')
    .populate('exam', 'examName subject')
    .limit(parseInt(limit));

    // Group results by comparison criteria
    const groupedResults = results.reduce((acc, result) => {
      let groupKey;
      
      switch (compareBy) {
        case 'department':
          groupKey = result.student.academicInfo.department?.toString() || 'Unknown';
          break;
        case 'subdepartment':
          groupKey = result.student.academicInfo.subDepartments?.[0]?.subDepartment?.toString() || 'Unknown';
          break;
        case 'batch':
          groupKey = result.student.academicInfo.batches?.[0]?.batch?.toString() || 'Unknown';
          break;
        case 'group':
          groupKey = result.examGroup._id.toString();
          break;
        default:
          groupKey = 'All';
      }
      
      if (!acc[groupKey]) {
        acc[groupKey] = [];
      }
      acc[groupKey].push(result);
      
      return acc;
    }, {});

    // Calculate statistics for each group
    const comparativeData = await Promise.all(
      Object.entries(groupedResults).map(async ([groupKey, groupResults]) => {
        const totalStudents = groupResults.length;
        const passedStudents = groupResults.filter(r => r.result.isPass).length;
        const averagePercentage = groupResults.reduce((sum, r) => sum + r.result.finalPercentage, 0) / totalStudents;
        const highestMarks = Math.max(...groupResults.map(r => r.result.finalMarks));
        const lowestMarks = Math.min(...groupResults.map(r => r.result.finalMarks));

        // Get group name based on comparison type
        let groupName = 'Unknown';
        if (compareBy === 'department' && groupKey !== 'Unknown') {
          const dept = await mongoose.model('Department').findById(groupKey);
          groupName = dept?.name || 'Unknown Department';
        } else if (compareBy === 'subdepartment' && groupKey !== 'Unknown') {
          const subDept = await mongoose.model('SubDepartment').findById(groupKey);
          groupName = subDept?.name || 'Unknown Sub-Department';
        } else if (compareBy === 'batch' && groupKey !== 'Unknown') {
          const batch = await mongoose.model('Batch').findById(groupKey);
          groupName = batch?.name || 'Unknown Batch';
        } else if (compareBy === 'group') {
          const group = groupResults[0]?.examGroup;
          groupName = group?.groupName || 'Unknown Group';
        }

        return {
          groupId: groupKey,
          groupName,
          statistics: {
            totalStudents,
            passedStudents,
            failedStudents: totalStudents - passedStudents,
            passPercentage: Math.round((passedStudents / totalStudents) * 100),
            averagePercentage: Math.round(averagePercentage),
            highestMarks: Math.round(highestMarks),
            lowestMarks: Math.round(lowestMarks)
          }
        };
      })
    );

    // Sort by average percentage (highest first)
    comparativeData.sort((a, b) => b.statistics.averagePercentage - a.statistics.averagePercentage);

    const report = {
      criteria: {
        compareBy,
        academicYear,
        subject,
        examType,
        totalExams: exams.length,
        totalResults: results.length
      },
      comparativeAnalysis: comparativeData,
      summary: {
        overallAverage: Math.round(
          comparativeData.reduce((sum, group) => sum + group.statistics.averagePercentage, 0) / comparativeData.length
        ),
        bestPerforming: comparativeData[0],
        totalGroups: comparativeData.length
      }
    };

    res.json({
      success: true,
      message: 'Comparative analysis report generated successfully',
      data: report
    });
  } catch (error) {
    console.error('Error generating comparative report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate comparative report',
      error: error.message
    });
  }
});

// 🏆 GET /api/exam-reports/top-performers - Top performers report
router.get('/top-performers', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const { 
      examId, 
      academicYear, 
      subject,
      limit = 20,
      groupBy = 'overall' // 'overall', 'department', 'subject'
    } = req.query;

    let query = { 
      'attendance.status': 'present',
      'result.isPublished': true,
      isDeleted: false
    };

    if (req.user.role === ROLES.TEACHER) query.student = { $in: await teacherStudentIds(req.user.id) };

    // Add filters
    if (examId) {
      query.exam = examId;
    } else {
      // If no specific exam, filter by academic year and subject
      let examQuery = { isDeleted: false };
      if (academicYear) examQuery['academicInfo.academicYear'] = academicYear;
      if (subject) examQuery.subject = new RegExp(subject, 'i');

      const matchingExams = await Exam.find(examQuery).select('_id');
      query.exam = { $in: matchingExams.map(e => e._id) };
    }

    const topResults = await ExamResult.find(query)
      .populate('student', 'personalInfo.fullName studentId academicInfo')
      .populate('exam', 'examName subject examType academicInfo')
      .populate('examGroup', 'groupName')
      .sort({ 'result.finalPercentage': -1 })
      .limit(parseInt(limit));

    const topPerformers = topResults.map((result, index) => ({
      rank: index + 1,
      student: {
        id: result.student._id,
        name: result.student.personalInfo.fullName,
        studentId: result.student.studentId,
        department: result.student.academicInfo.department
      },
      exam: {
        id: result.exam._id,
        name: result.exam.examName,
        subject: result.exam.subject,
        type: result.exam.examType
      },
      group: result.examGroup.groupName,
      performance: {
        marks: result.result.finalMarks,
        totalMarks: result.marks.totalMaxMarks,
        percentage: result.result.finalPercentage,
        grade: result.result.grade
      }
    }));

    // Group by criteria if requested
    let groupedPerformers = { 'Overall': topPerformers };
    
    if (groupBy === 'department') {
      groupedPerformers = topPerformers.reduce((acc, performer) => {
        const dept = performer.student.department?.toString() || 'Unknown';
        if (!acc[dept]) acc[dept] = [];
        acc[dept].push(performer);
        return acc;
      }, {});
    } else if (groupBy === 'subject') {
      groupedPerformers = topPerformers.reduce((acc, performer) => {
        const subject = performer.exam.subject;
        if (!acc[subject]) acc[subject] = [];
        acc[subject].push(performer);
        return acc;
      }, {});
    }

    const report = {
      criteria: {
        examId,
        academicYear,
        subject,
        groupBy,
        limit: parseInt(limit)
      },
      topPerformers: groupedPerformers,
      summary: {
        totalStudents: topResults.length,
        averageOfTop: topResults.length > 0 ? 
          Math.round(topResults.reduce((sum, r) => sum + r.result.finalPercentage, 0) / topResults.length) : 0,
        highestPercentage: topResults.length > 0 ? topResults[0].result.finalPercentage : 0
      }
    };

    res.json({
      success: true,
      message: 'Top performers report generated successfully',
      data: report
    });
  } catch (error) {
    console.error('Error generating top performers report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate top performers report',
      error: error.message
    });
  }
});

// 📉 GET /api/exam-reports/defaulters - Poor performers/defaulters report
router.get('/defaulters', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const { 
      examId, 
      academicYear, 
      subject,
      threshold = 40, // Percentage threshold for defaulters
      includeAbsent = 'true',
      limit = 50
    } = req.query;

    let query = { 
      isDeleted: false
    };

    if (req.user.role === ROLES.TEACHER) query.student = { $in: await teacherStudentIds(req.user.id) };

    // Add attendance filter
    if (includeAbsent === 'true') {
      query['attendance.status'] = { $in: ['present', 'absent'] };
    } else {
      query['attendance.status'] = 'present';
    }

    // Add exam filters
    if (examId) {
      query.exam = examId;
    } else {
      let examQuery = { isDeleted: false };
      if (academicYear) examQuery['academicInfo.academicYear'] = academicYear;
      if (subject) examQuery.subject = new RegExp(subject, 'i');

      const matchingExams = await Exam.find(examQuery).select('_id');
      query.exam = { $in: matchingExams.map(e => e._id) };
    }

    // Add performance filter
    query.$or = [
      { 'result.finalPercentage': { $lt: parseFloat(threshold) } },
      { 'attendance.status': 'absent' }
    ];

    const defaulterResults = await ExamResult.find(query)
      .populate('student', 'personalInfo.fullName studentId academicInfo personalInfo.contact')
      .populate('exam', 'examName subject examType')
      .populate('examGroup', 'groupName')
      .sort({ 'result.finalPercentage': 1 })
      .limit(parseInt(limit));

    const defaulters = defaulterResults.map(result => ({
      student: {
        id: result.student._id,
        name: result.student.personalInfo.fullName,
        studentId: result.student.studentId,
        department: result.student.academicInfo.department,
        contact: {
          phone: result.student.personalInfo.contact?.phone,
          email: result.student.personalInfo.contact?.email,
          parentPhone: result.student.personalInfo.contact?.emergencyContact?.phone
        }
      },
      exam: {
        id: result.exam._id,
        name: result.exam.examName,
        subject: result.exam.subject,
        type: result.exam.examType
      },
      group: result.examGroup.groupName,
      performance: {
        attendance: result.attendance.status,
        marks: result.result.finalMarks,
        totalMarks: result.marks.totalMaxMarks,
        percentage: result.result.finalPercentage,
        grade: result.result.grade,
        status: result.result.status
      },
      issues: {
        isAbsent: result.attendance.status === 'absent',
        isBelowThreshold: result.result.finalPercentage < parseFloat(threshold),
        marginOfPass: result.result.marginOfPass
      }
    }));

    // Group by categories
    const categorized = {
      absent: defaulters.filter(d => d.performance.attendance === 'absent'),
      belowThreshold: defaulters.filter(d => d.performance.attendance === 'present' && d.performance.percentage < parseFloat(threshold)),
      failed: defaulters.filter(d => d.performance.status === 'fail'),
      needsAttention: defaulters.filter(d => d.performance.percentage >= parseFloat(threshold) && d.performance.percentage < 60)
    };

    const report = {
      criteria: {
        examId,
        academicYear,
        subject,
        threshold: parseFloat(threshold),
        includeAbsent: includeAbsent === 'true'
      },
      summary: {
        totalDefaulters: defaulters.length,
        absentStudents: categorized.absent.length,
        belowThreshold: categorized.belowThreshold.length,
        failedStudents: categorized.failed.length,
        needsAttention: categorized.needsAttention.length
      },
      categorized,
      allDefaulters: defaulters
    };

    res.json({
      success: true,
      message: 'Defaulters report generated successfully',
      data: report
    });
  } catch (error) {
    console.error('Error generating defaulters report:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate defaulters report',
      error: error.message
    });
  }
});

// 📊 GET /api/exam-reports/dashboard - Exam dashboard summary
router.get('/dashboard', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const { academicYear } = req.query;
    const currentYear = academicYear || new Date().getFullYear() + '-' + (new Date().getFullYear() + 1);

    // Get exams for the academic year
    const exams = await Exam.find({
      'academicInfo.academicYear': currentYear,
      isDeleted: false
    });

    const examIds = exams.map(e => e._id);
    const roster = req.user.role === ROLES.TEACHER ? { student: { $in: await teacherStudentIds(req.user.id) } } : {};

    // Get upcoming exams with populated subjects
    const upcomingExamsQuery = Exam.findUpcomingExams(30);
    const upcomingExams = await upcomingExamsQuery.populate({
      path: 'subjects.subject',
      select: 'name code'
    });

    // Get recent results
    const recentResults = await ExamResult.find({
      ...roster,
      exam: { $in: examIds },
      'result.isPublished': true,
      isDeleted: false
    })
    .populate('exam', 'examName subject')
    .populate('student', 'personalInfo.fullName studentId')
    .sort({ 'result.publishedAt': -1 })
    .limit(10);

    // Calculate overall statistics
    const totalExams = exams.length;
    const completedExams = exams.filter(e => e.status === 'completed' || e.status === 'results-published').length;
    const ongoingExams = exams.filter(e => e.status === 'ongoing').length;
    const scheduledExams = exams.filter(e => e.status === 'scheduled').length;

    // Get total students and results
    const totalResults = await ExamResult.countDocuments({
      ...roster,
      exam: { $in: examIds },
      isDeleted: false
    });

    const publishedResults = await ExamResult.countDocuments({
      ...roster,
      exam: { $in: examIds },
      'result.isPublished': true,
      isDeleted: false
    });

    // Subject-wise performance
    const subjectStats = await ExamResult.aggregate([
      { $match: { ...roster, exam: { $in: examIds }, 'attendance.status': 'present', isDeleted: false } },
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
      { $sort: { averagePercentage: -1 } }
    ]);

    const dashboard = {
      academicYear: currentYear,
      examStatistics: {
        totalExams,
        completedExams,
        ongoingExams,
        scheduledExams,
        draftExams: exams.filter(e => e.status === 'draft').length,
        upcomingExams: upcomingExams.length
      },
      resultStatistics: {
        totalResults,
        publishedResults,
        pendingResults: totalResults - publishedResults,
        publicationRate: totalResults > 0 ? Math.round((publishedResults / totalResults) * 100) : 0
      },
      upcomingExams: upcomingExams.slice(0, 5).map(exam => {
        const examDate = new Date(exam.examDate);
        const now = new Date();
        const daysUntil = Math.ceil((examDate - now) / (1000 * 60 * 60 * 24));
        
        // Get first subject name if subjects exist
        let subjectName = 'N/A';
        if (exam.subjects && exam.subjects.length > 0) {
          // If subjects are populated, get the name, otherwise it's just an ID
          const firstSubject = exam.subjects[0];
          if (firstSubject.subject && typeof firstSubject.subject === 'object') {
            subjectName = firstSubject.subject.name || 'N/A';
          } else if (firstSubject.subjectName) {
            subjectName = firstSubject.subjectName;
          }
        }
        
        return {
          examId: exam.examId || exam._id.toString(),
          examName: exam.name || exam.examName || 'Unnamed Exam',
          subject: subjectName,
          startDate: exam.examDate,
          daysUntil: daysUntil >= 0 ? daysUntil : 0,
          status: exam.status || 'scheduled'
        };
      }),
      recentResults: recentResults.map(result => ({
        studentName: result.student.personalInfo.fullName,
        studentId: result.student.studentId,
        examName: result.exam.examName,
        subject: result.exam.subject,
        percentage: result.result.finalPercentage,
        grade: result.result.grade,
        publishedAt: result.result.publishedAt
      })),
      subjectPerformance: subjectStats.map(stat => ({
        subject: stat._id,
        totalStudents: stat.totalStudents,
        averagePercentage: Math.round(stat.averagePercentage),
        passPercentage: Math.round(stat.passPercentage),
        passedStudents: stat.passedStudents
      }))
    };

    res.json({
      success: true,
      message: 'Exam dashboard generated successfully',
      data: dashboard
    });
  } catch (error) {
    console.error('Error generating exam dashboard:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate exam dashboard',
      error: error.message
    });
  }
});

const pdfStaff = [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF];
const canReadExam = (exam, user) => ![ROLES.TEACHER, ROLES.HOD].includes(user.role) || hasTeacherExamAccess(exam, user.id);

router.get('/pdf/subject/:examId/:subjectId', auth, permit(...pdfStaff), async (req, res) => {
  try {
    const exam = await Exam.findOne(buildReportExamQuery({ examId: req.params.examId })).populate('subjects.subject', 'name code');
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });
    if (!canReadExam(exam, req.user)) return res.status(403).json({ success: false, message: 'You do not have access to this exam.' });
    const subject = exam.subjects.find(item => String(item.subject?._id) === req.params.subjectId)?.subject;
    if (!subject) return res.status(404).json({ success: false, message: 'Subject is not part of this exam' });
    const roster = req.user.role === ROLES.TEACHER ? { student: { $in: await teacherStudentIds(req.user.id) } } : {};
    const entries = await loadReportEntries({ exam: exam._id, ...roster });
    if (!entries.length) return res.status(404).json({ success: false, message: 'No marks found for this exam' });
    await sendReportPdf(res, 'subject-marks-register.pdf', output => generateSubjectMarksheet(exam, subject, entries, output));
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to generate subject report', error: error.message });
  }
});

router.get('/pdf/student/:studentId', auth, permit(...pdfStaff, ROLES.STUDENT), requireAssignedStudent, async (req, res) => {
  try {
    const { studentId } = req.params;
    const family = req.user.role === ROLES.STUDENT;
    const assignedTeacher = req.user.role === ROLES.TEACHER;
    if (family && req.user.linkedStudent?.toString() !== studentId) return res.status(403).json({ success: false, message: 'You can only view your linked student report.' });
    if (!mongoose.isValidObjectId(studentId)) return res.status(400).json({ success: false, message: 'Invalid student ID' });
    const student = await Student.findById(studentId).populate('department', 'name code').populate('subDepartments', 'name code');
    if (!student) return res.status(404).json({ success: false, message: 'Student not found' });
    const filters = Object.fromEntries(['academicYear', 'term', 'examType', 'examId']
      .filter(key => typeof req.query[key] === 'string' && req.query[key].trim() && !['undefined', 'null'].includes(req.query[key]))
      .map(key => [key, req.query[key].trim()]));
    const exams = await Exam.find(buildReportExamQuery(filters)).populate('subjects.subject', 'name code');
    const permitted = exams.filter(exam => assignedTeacher || canReadExam(exam, req.user));
    const entries = await loadReportEntries({ student: studentId, exam: { $in: permitted.map(exam => exam._id) } }, family || assignedTeacher);
    if (!entries.length) return res.status(404).json({ success: false, message: 'No available results match the selected exam or term.' });
    entries.sort((a, b) => new Date(a.exam.examDate || 0) - new Date(b.exam.examDate || 0));
    await sendReportPdf(res, 'student-progress-report.pdf', output => generateStudentMarksheet(student, {}, entries, output));
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to generate student report', error: error.message });
  }
});

router.get('/pdf/exam/:examId', auth, permit(...pdfStaff), async (req, res) => {
  try {
    const exam = await Exam.findOne(buildReportExamQuery({ examId: req.params.examId })).populate('subjects.subject', 'name code');
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });
    if (!canReadExam(exam, req.user)) return res.status(403).json({ success: false, message: 'You do not have access to this exam.' });
    const roster = req.user.role === ROLES.TEACHER ? { student: { $in: await teacherStudentIds(req.user.id) } } : {};
    const entries = await loadReportEntries({ exam: exam._id, ...roster });
    if (!entries.length) return res.status(404).json({ success: false, message: 'No results found for this exam' });
    const cards = req.query.layout === 'cards';
    await sendReportPdf(res, cards ? 'student-result-cards.pdf' : 'exam-result-register.pdf',
      output => cards ? generateExamResultCards(exam, entries, output) : generateCompleteExamReport(exam, entries, output));
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to generate exam report', error: error.message });
  }
});

export default router;
