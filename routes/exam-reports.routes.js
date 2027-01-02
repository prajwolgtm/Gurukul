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
import { buildReportExamQuery, buildResultReport, referenceId } from '../utils/resultReport.js';
import { loadReportEntries, examReportResponse, reportSubjectMarks, sortReportEntries } from '../utils/resultReportData.js';
import { sendReportPdf } from '../utils/sendReportPdf.js';
import { canViewExamRemarks, examMarksAudience, hasWholeExamView } from '../utils/subjectAccess.js';

import { requireAssignedStudent, teacherStudentIds } from '../utils/teacherStudentScope.js';

const router = express.Router();
const hasTeacherExamAccess = (exam, userId) => {
  const id = String(userId);
  return referenceId(exam.createdBy) === id || hasWholeExamView(exam, id) ||
    exam.subjects?.some(subject => subject.teacherAccess?.some(link => referenceId(link.teacher) === id));
};

// ==================== EXAM REPORTING APIS ====================

// 📊 GET /api/exam-reports/exam/:examId - Complete exam report
router.get('/exam/:examId', auth, permit(ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF), async (req, res) => {
  try {
    const exam = await Exam.findOne(buildReportExamQuery({ examId: req.params.examId }))
      .select(canViewExamRemarks(req.user.role) ? '+remarks' : '-remarks')
      .populate('subjects.subject', 'name code');
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });
    const teacher = req.user.role === ROLES.TEACHER;
    if ((teacher || req.user.role === ROLES.HOD) && !hasTeacherExamAccess(exam, req.user.id)) {
      return res.status(403).json({ success: false, message: 'You do not have access to this exam report.' });
    }
    const assignedIds = teacher ? await teacherStudentIds(req.user.id) : null;
    const wholeExamView = teacher && hasWholeExamView(exam, req.user.id);
    const scoped = teacher && !wholeExamView;
    const pdfStudentIds = teacher ? new Set(assignedIds.map(String)) : null;
    if (scoped) exam.customStudents = exam.customStudents.filter(student => pdfStudentIds.has(referenceId(student)));

    const audience = await examMarksAudience(exam);
    const [entries, students] = await Promise.all([
      loadReportEntries({ exam: exam._id, ...(scoped && { student: { $in: assignedIds } }) }),
      exam.selectionType ? Student.find(scoped ? { $and: [audience, { _id: { $in: assignedIds } }] } : audience)
        .select('fullName admissionNo batches').populate('batches', 'name').lean() : []
    ]);
    const markedStudents = new Set(entries.map(entry => referenceId(entry.student)));
    const pending = students.filter(student => !markedStudents.has(referenceId(student)))
      .map(student => ({ student, unmarked: true }));
    const data = examReportResponse(exam, sortReportEntries([...entries, ...pending]), req.query.format === 'detailed', pdfStudentIds);
    res.json({ success: true, data: {
      ...data, wholeExamView, canDownloadExamPdfs: !teacher || entries.some(entry => pdfStudentIds.has(referenceId(entry.student)))
    } });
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
    const { studentId } = req.params;
    const { academicYear, subject, examType, includeUnpublished } = req.query;
    const studentRole = req.user.role === ROLES.STUDENT;
    const teacher = req.user.role === ROLES.TEACHER;
    const publishedOnly = studentRole || (teacher ? includeUnpublished === 'false' : includeUnpublished !== 'true');
    if (studentRole && referenceId(req.user.linkedStudent) !== studentId) {
      return res.status(403).json({ success: false, message: 'Students can only view their own reports' });
    }
    const student = await Student.findOne({ _id: studentId, isDeleted: { $ne: true } })
      .populate('department', 'name').lean();
    if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

    const exams = await Exam.find(buildReportExamQuery({ academicYear, examType })).distinct('_id');
    const entries = await loadReportEntries({ student: studentId, exam: { $in: exams } },
      publishedOnly, { includeExamRemarks: canViewExamRemarks(req.user.role) });
    const subjectFilter = typeof subject === 'string' ? subject.trim().toLowerCase() : '';
    const statsBySubject = new Map();
    const results = entries.flatMap(entry => {
      const exam = entry.exam;
      const report = buildResultReport(exam, entry);
      const names = report.rows.map(row => row.name);
      if (subjectFilter && !names.some(name => name.toLowerCase().includes(subjectFilter))) return [];
      for (const row of report.rows) {
        if (row.status === 'Pending' || row.status === 'Absent') continue;
        const stats = statsBySubject.get(row.name) || { subject: row.name, totalExams: 0, passedExams: 0, totalPercentage: 0 };
        stats.totalExams++;
        if (row.status === 'Pass') stats.passedExams++;
        stats.totalPercentage += 100 * row.obtained / row.maximum;
        statsBySubject.set(row.name, stats);
      }
      return [{
        examId: exam._id, examName: exam.name || exam.examName, subject: names.join(', '), examType: exam.examType,
        examRemarks: exam.remarks, date: exam.examDate || exam.schedule?.startDate, attendance: report.status === 'Absent' ? 'absent' : 'present',
        marks: {
          obtained: report.complete ? report.total : null, total: report.maximum, percentage: report.percentage,
          subjectMarks: reportSubjectMarks(report.rows, canViewExamRemarks(req.user.role))
        },
        isPublished: report.published,
        grade: report.grade, status: report.status, isPass: report.status === 'Pass',
        group: entry.examGroup?.groupName, rank: entry.rank ?? entry.result?.position
      }];
    }).sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

    const graded = results.filter(result => result.attendance === 'present' && result.marks.percentage !== null);
    const percentages = graded.map(result => result.marks.percentage);
    const passedExams = graded.filter(result => result.isPass).length;
    const gradeDistribution = {};
    for (const result of graded) {
      if (result.grade) gradeDistribution[result.grade] = (gradeDistribution[result.grade] || 0) + 1;
    }
    const subjectPerformance = [...statsBySubject.values()].map(({ totalPercentage, ...stats }) => ({
      ...stats, averagePercentage: Math.round(totalPercentage / stats.totalExams),
      passPercentage: Math.round(100 * stats.passedExams / stats.totalExams)
    }));
    res.json({ success: true, data: {
      student: {
        id: student._id, name: student.fullName || student.personalInfo?.fullName,
        studentId: student.admissionNo || student.studentId, department: student.department?.name || student.academicInfo?.department?.name,
        academicYear: student.academicYear || student.academicInfo?.academicYear
      },
      overview: {
        totalExams: graded.length, passedExams, failedExams: graded.filter(result => result.status === 'Fail').length,
        passPercentage: graded.length ? Math.round(100 * passedExams / graded.length) : 0,
        averagePercentage: percentages.length ? Math.round(percentages.reduce((sum, value) => sum + value, 0) / percentages.length) : 0,
        highestPercentage: percentages.length ? Math.round(Math.max(...percentages)) : 0,
        lowestPercentage: percentages.length ? Math.round(Math.min(...percentages)) : 0, gradeDistribution
      },
      subjectPerformance,
      trend: graded.slice(0, 10).map(({ marks, examName, subject, date, grade, status }) =>
        ({ examName, subject, date, grade, status, percentage: marks.percentage })),
      examResults: results
    } });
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
