import express from 'express';
import LeaveRequest from '../models/LeaveRequest.js';
import VisitRequest from '../models/VisitRequest.js';
import Student from '../models/Student.js';
import User from '../models/User.js';
import Department from '../models/Department.js';
import SubDepartment from '../models/SubDepartment.js';
import { auth, officeActionAuth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { ROLES } from '../utils/roles.js';
import { getAcademicYearFromDate, getAcademicYearDates } from '../utils/academicYear.js';
import { buildIndiaDateTime, formatIndiaDateTime } from '../utils/indiaTime.js';
import staffLeaveRouter, { staffVisitRouter } from './staff-leave.routes.js';
import { notifyGate, notifyRequest } from '../utils/notifications.js';
import { canReceiveNotification } from '../utils/notificationAccess.js';
import { leaveReturnFilter, recordLeaveReturn, returnGraceMs } from '../utils/leaveReturn.js';
import { generateQRPass, verifyQRPass } from '../utils/qrCodeGenerator.js';
import { parentLeaveScope, requestParentContact, staffStudentScope } from '../utils/leaveAccess.js';
import { parseVisitDetails } from '../utils/visitDetails.js';
import gateHistoryRouter from './gate-history.routes.js';

const router = express.Router();
router.use('/gate/history', gateHistoryRouter);
router.use('/leave/on-behalf', staffLeaveRouter);
router.use('/visit/on-behalf', staffVisitRouter);

const GATE_ROLES = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.SECURITY, ROLES.CARETAKER];
const CHILD_EXIT_APPROVERS = [ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR];
const RETURN_APPROVERS = [...CHILD_EXIT_APPROVERS, ROLES.OFFICE_STAFF];

async function recordVisitCheckout(request, actor, at) {
  if (request.wantsShortOuting && request.qrPass.childOutTime && !request.qrPass.childReturnTime) return false;
  const updated = await VisitRequest.updateOne({
    _id: request._id, status: request.status, 'qrPass.entryTime': request.qrPass.entryTime,
    'qrPass.exitTime': null, 'qrPass.childOutTime': request.qrPass.childOutTime || null
  }, { $set: {
    'qrPass.exitTime': at, 'gateActors.exit': actor, 'qrPass.usedBy': actor, checkOutTime: at,
    ...(request.checkInTime && !request.actualDuration && {
      actualDuration: Math.round((at - request.checkInTime) / 60000)
    })
  } });
  if (!updated.modifiedCount) return false;
  request.qrPass.exitTime = at;
  await notifyGate(request, 'visit', 'gate_exited', at);
  return true;
}

const getVisitGateWindow = (request) => {
  const visitDate = request.approvedDate || request.preferredDate;
  const startTime = request.approvedStartTime || request.preferredStartTime;
  const endTime = request.approvedEndTime || request.preferredEndTime;
  const startsAt = buildIndiaDateTime(visitDate, startTime);
  const endsAt = buildIndiaDateTime(visitDate, endTime);
  const lastEntryAt = endsAt ? new Date(endsAt.getTime() + 60 * 60 * 1000) : null;
  return { startsAt, endsAt, lastEntryAt };
};

const getVisitGateStatus = (request) => {
  if (!request?.qrPass?.entryTime) return 'awaiting_visit_entry';
  if (request.wantsShortOuting) {
    if (!request.qrPass.childExitApprovedAt) return 'visitor_inside_waiting_child_exit_approval';
    if (!request.qrPass.childOutTime) return 'child_exit_approved_waiting_scan';
    if (!request.qrPass.childReturnTime) return 'student_out_on_visit';
  }
  if (!request.qrPass.exitTime) return 'visitor_inside';
  return 'completed';
};

const getVisitQrPassResponse = (request) => {
  const qrPass = request?.qrPass;
  if (!qrPass) return null;
  return {
    qrCode: qrPass.qrCode,
    qrData: qrPass.qrData,
    validUntil: qrPass.validUntil,
    entryTime: qrPass.entryTime,
    exitTime: qrPass.exitTime,
    isUsed: qrPass.isUsed,
    childExitApprovedAt: qrPass.childExitApprovedAt,
    expectedDropAt: qrPass.expectedDropAt,
    childExitNotes: qrPass.childExitNotes,
    childOutTime: qrPass.childOutTime,
    childReturnTime: qrPass.childReturnTime,
    childReturnLateByMinutes: qrPass.childReturnLateByMinutes || 0,
    gateStatus: getVisitGateStatus(request),
    childExitPass: qrPass.childExitPass?.qrData ? {
      qrCode: qrPass.childExitPass.qrCode,
      qrData: qrPass.childExitPass.qrData,
      validUntil: qrPass.childExitPass.validUntil,
      usedAt: qrPass.childExitPass.usedAt
    } : null,
    childReturnPass: qrPass.childReturnPass?.qrData ? {
      qrCode: qrPass.childReturnPass.qrCode,
      qrData: qrPass.childReturnPass.qrData,
      validUntil: qrPass.childReturnPass.validUntil,
      usedAt: qrPass.childReturnPass.usedAt
    } : null
  };
};

const getLeaveGateStatus = (request) => {
  if (!request?.qrPass?.entryTime) return 'awaiting_parent_entry';
  if (!request.qrPass.childExitApprovedAt) return 'parent_inside_waiting_child_exit_approval';
  if (!request.qrPass.childOutTime) return 'child_exit_approved_waiting_scan';
  if (!request.qrPass.childReturnTime) return 'student_on_leave';
  return 'completed';
};

const getLeaveExpectedDropAt = (request, expectedDropDate, expectedDropTime) => {
  if (expectedDropDate && expectedDropTime) {
    return buildIndiaDateTime(expectedDropDate, expectedDropTime);
  }

  if (request.endDate) {
    return buildIndiaDateTime(request.endDate, request.endTime || '18:00');
  }

  return null;
};

const getLeaveQrPassResponse = (qrPass) => {
  if (!qrPass) return null;
  return {
    qrCode: qrPass.qrCode,
    qrData: qrPass.qrData,
    validUntil: qrPass.validUntil,
    isUsed: qrPass.isUsed,
    usedAt: qrPass.usedAt,
    entryTime: qrPass.entryTime,
    childExitApprovedAt: qrPass.childExitApprovedAt,
    expectedDropAt: qrPass.expectedDropAt,
    childExitNotes: qrPass.childExitNotes,
    childOutTime: qrPass.childOutTime,
    childReturnTime: qrPass.childReturnTime,
    childReturnLateByMinutes: qrPass.childReturnLateByMinutes || 0,
    lateReturnNotedAt: qrPass.lateReturnNotedAt,
    blockedReturnAt: qrPass.blockedReturnAt,
    returnOverrideAt: qrPass.returnOverrideAt,
    exitTime: qrPass.exitTime,
    gateStatus: getLeaveGateStatus({ qrPass }),
    childExitPass: qrPass.childExitPass?.qrData ? {
      qrCode: qrPass.childExitPass.qrCode,
      qrData: qrPass.childExitPass.qrData,
      validUntil: qrPass.childExitPass.validUntil,
      usedAt: qrPass.childExitPass.usedAt
    } : null,
    childReturnPass: qrPass.childReturnPass?.qrData ? {
      qrCode: qrPass.childReturnPass.qrCode,
      qrData: qrPass.childReturnPass.qrData,
      validUntil: qrPass.childReturnPass.validUntil,
      usedAt: qrPass.childReturnPass.usedAt
    } : null
  };
};

// ==================== LEAVE REQUESTS ====================

// @route   POST /api/requests/leave
// @desc    Create leave request (Parents only)
// @access  Private
router.post('/leave', auth, permit(ROLES.PARENT), async (req, res) => {
  try {
    const {
      leaveType,
      startDate,
      endDate,
      isFullDay = true,
      startTime,
      endTime,
      reason,
      emergencyContact,
      priority = 'medium',
      parentNotes
    } = req.body;

    const parentId = req.user.id;
    const parentEmail = req.user.email?.toLowerCase();
    const linkedStudentId = req.user.linkedStudent; // From JWT token

    // STRICT: Find student ONLY by linkedStudent or guardianEmail (NOT student's own email)
    const normalizedParentEmail = parentEmail?.trim();
    let student = null;
    
    // First try using the linkedStudent from JWT token if available
    if (linkedStudentId) {
      student = await Student.findOne({
        _id: linkedStudentId,
        $or: [
          { linkedStudent: parentId },
          { guardianEmail: normalizedParentEmail }
        ]
      })
        .populate('department', 'name code')
        .populate('subDepartments', 'name code')
        .populate('batches', 'name code');
      
      // SECURITY: Verify this is NOT a student's own email
      if (student && student.email && student.email.toLowerCase().trim() === normalizedParentEmail) {
        student = null; // Reject if it's student's own email
      }
    }
    
    // If not found, try by linkedStudent or guardianEmail ONLY
    if (!student) {
      student = await Student.findOne({ 
        linkedStudent: parentId
      })
        .populate('department', 'name code')
        .populate('subDepartments', 'name code')
        .populate('batches', 'name code');
    }
    
    if (!student && normalizedParentEmail) {
      student = await Student.findOne({ 
        guardianEmail: normalizedParentEmail
      })
        .populate('department', 'name code')
        .populate('subDepartments', 'name code')
        .populate('batches', 'name code');
      
      // SECURITY: Verify this is NOT a student's own email
      if (student && student.email && student.email.toLowerCase().trim() === normalizedParentEmail) {
        student = null; // Reject if it's student's own email
      }
    }

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'No student found linked to your account. Only parent emails (stored in "Parent Email" field) can access parent portal. Student emails cannot be used.'
      });
    }
    
    // SECURITY CHECK: Verify the student is linked to this parent
    if (student.linkedStudent && student.linkedStudent.toString() !== parentId) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This student is linked to a different parent account.'
      });
    }

    // Validate dates
    const startDateObj = new Date(startDate);
    const endDateObj = new Date(endDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (startDateObj < today) {
      return res.status(400).json({
        success: false,
        message: 'Leave start date cannot be in the past'
      });
    }

    if (endDateObj < startDateObj) {
      return res.status(400).json({
        success: false,
        message: 'Leave end date cannot be before start date'
      });
    }

    // Generate unique request ID
    const requestId = await LeaveRequest.generateRequestId();

    // Create leave request
    const leaveRequest = await LeaveRequest.create({
      requestId,
      student: student._id,
      requestedBy: parentId,
      leaveType,
      startDate: startDateObj,
      endDate: endDateObj,
      isFullDay,
      startTime: isFullDay ? null : startTime,
      endTime: isFullDay ? null : endTime,
      reason,
      emergencyContact,
      priority,
      parentNotes,
      isUrgent: priority === 'urgent'
    });

    await notifyRequest(leaveRequest, 'leave', 'submitted', req.user.id);

    // Populate the response
    await leaveRequest.populate([
      { 
        path: 'student', 
        select: 'fullName admissionNo department subDepartments batches',
        populate: [
          { path: 'department', select: 'name code' },
          { path: 'subDepartments', select: 'name code' },
          { path: 'batches', select: 'name code' }
        ]
      },
      { path: 'requestedBy', select: 'fullName email phone' }
    ]);

    res.status(201).json({
      success: true,
      message: 'Leave request submitted successfully',
      leaveRequest: {
        id: leaveRequest._id,
        requestId: leaveRequest.requestId,
        student: {
          name: leaveRequest.student.fullName,
          studentId: leaveRequest.student.admissionNo
        },
        leaveType: leaveRequest.leaveType,
        startDate: leaveRequest.startDate,
        endDate: leaveRequest.endDate,
        isFullDay: leaveRequest.isFullDay,
        totalDays: leaveRequest.totalDays,
        reason: leaveRequest.reason,
        priority: leaveRequest.priority,
        status: leaveRequest.status,
        createdAt: leaveRequest.createdAt
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   GET /api/requests/leave
// @desc    Get leave requests (Parents see their own, others see based on authority)
// @access  Private
router.get('/leave', auth, async (req, res) => {
  try {
    const { status, startDate, endDate, academicYear, page = 1, limit = 10, requestId } = req.query;
    const userId = req.user.id;
    const userRole = req.user.role;

    let query = {};
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !/^[a-z0-9-]{1,60}$/i.test(requestId)) {
        return res.status(400).json({ success: false, message: 'Invalid request reference.' });
      }
      query.requestId = requestId;
    }
    let populateFields = [
      { 
        path: 'student', 
        select: 'fullName admissionNo department subDepartments batches', 
        populate: [
          { path: 'department', select: 'name code' },
          { path: 'subDepartments', select: 'name code' },
          { path: 'batches', select: 'name code' }
        ]
      },
      { path: 'requestedBy', select: 'fullName email phone' },
      { path: 'reviewedBy', select: 'fullName role' }
    ];

    // Filter based on user role
    if (userRole === ROLES.PARENT) {
      Object.assign(query, await parentLeaveScope(req.user));
    } else if (userRole === ROLES.ADMIN || userRole === ROLES.PRINCIPAL || userRole === ROLES.OFFICE_STAFF) {
      // Can see all requests
    } else if (userRole === ROLES.COORDINATOR) {
      // Can see requests for students in their sub-departments
      const subDepartments = await SubDepartment.find({ coordinator: userId }).select('_id');
      if (subDepartments.length > 0) {
        const subDeptIds = subDepartments.map(sd => sd._id);
        const students = await Student.find({ 
          subDepartments: { $in: subDeptIds }
        }).select('_id');
        query.student = { $in: students.map(s => s._id) };
      } else {
        query.student = { $in: [] }; // Empty result if not coordinator of any sub-department
      }
    } else if (userRole === ROLES.HOD) {
      // Can see requests for students in their department
      const department = await Department.findOne({ hod: userId });
      if (department) {
        const students = await Student.find({ department: department._id }).select('_id');
        query.student = { $in: students.map(s => s._id) };
      } else {
        query.student = { $in: [] }; // Empty result if not HOD of any department
      }
    } else if (userRole === ROLES.TEACHER) {
      // Check if they're assigned to any departments/sub-departments/batches
      const teacher = await User.findById(userId);
      const teacherAssignments = teacher?.activeTeachingAssignments || [];
      
      if (teacherAssignments.length > 0) {
        const assignedBatchIds = teacher.assignedBatches;
        const assignedDepartmentIds = teacher.assignedDepartments;
        const assignedSubDepartmentIds = teacher.assignedSubDepartments;
        
        // Find students in assigned batches, departments, or sub-departments
        const students = await Student.find({
          $or: [
            { department: { $in: assignedDepartmentIds } },
            { subDepartments: { $in: assignedSubDepartmentIds } },
            { batches: { $in: assignedBatchIds } }
          ]
        }).select('_id');
        
        query.student = { $in: students.map(s => s._id) };
      } else {
        // Check if they're a coordinator of any sub-department (legacy)
        const subDepartment = await SubDepartment.findOne({ coordinator: userId });
        if (subDepartment) {
          const students = await Student.find({ 
            subDepartments: subDepartment._id
          }).select('_id');
          query.student = { $in: students.map(s => s._id) };
        } else {
          query.student = { $in: [] }; // Empty result if not assigned anywhere
        }
      }
    }

    // Apply additional filters
    if (status) {
      query.status = status;
    }

    if (startDate || endDate) {
      query.startDate = {};
      if (startDate) query.startDate.$gte = new Date(startDate);
      if (endDate) query.startDate.$lte = new Date(endDate);
    }

    // Filter by academic year if provided
    let leaveRequests;
    if (academicYear && academicYear !== 'all') {
      // Get all requests first, then filter by academic year
      const allRequests = await LeaveRequest.find(query)
        .populate(populateFields)
        .sort({ createdAt: -1 });
      
      // Filter by academic year based on startDate
      leaveRequests = allRequests.filter(req => {
        const reqAcademicYear = getAcademicYearFromDate(req.startDate);
        return reqAcademicYear === academicYear;
      });
      
      // Apply pagination manually
      const totalRequests = leaveRequests.length;
      const startIndex = (page - 1) * limit;
      leaveRequests = leaveRequests.slice(startIndex, startIndex + parseInt(limit));
      
      return res.json({
        success: true,
        data: leaveRequests.map(req => ({
          id: req._id,
          requestId: req.requestId,
          student: {
            name: req.student?.fullName,
            studentId: req.student?.admissionNo,
            department: req.student?.department?._id || req.student?.department,
            activeBatches: Array.isArray(req.student?.batches) ? req.student.batches : [],
            activeSubDepartments: Array.isArray(req.student?.subDepartments) ? req.student.subDepartments : []
          },
          requestedBy: req.requestedBy,
          onBehalfOfParent: req.onBehalfOfParent,
          leaveType: req.leaveType,
          startDate: req.startDate,
          endDate: req.endDate,
          isFullDay: req.isFullDay,
          totalDays: req.totalDays,
          reason: req.reason,
          priority: req.priority,
          status: req.status,
          reviewedBy: req.reviewedBy,
          reviewDate: req.reviewDate,
          reviewComments: req.reviewComments,
          isOverdue: req.isOverdue,
          isActive: req.isActive,
          qrPass: getLeaveQrPassResponse(req.qrPass),
          createdAt: req.createdAt
        })),
        pagination: {
          currentPage: parseInt(page),
          totalPages: Math.ceil(totalRequests / limit),
          totalRequests,
          hasMore: page < Math.ceil(totalRequests / limit)
        }
      });
    }

    const totalRequests = await LeaveRequest.countDocuments(query);
    leaveRequests = await LeaveRequest.find(query)
      .populate(populateFields)
      .sort({ createdAt: -1 })
      .limit(limit * 1)
      .skip((page - 1) * limit);

    res.json({
      success: true,
      data: leaveRequests.map(req => ({
        id: req._id,
        requestId: req.requestId,
        student: {
          name: req.student?.fullName,
          studentId: req.student?.admissionNo,
          department: req.student?.department?._id || req.student?.department,
          activeBatches: Array.isArray(req.student?.batches) ? req.student.batches : [],
          activeSubDepartments: Array.isArray(req.student?.subDepartments) ? req.student.subDepartments : []
        },
        requestedBy: req.requestedBy,
        onBehalfOfParent: req.onBehalfOfParent,
        leaveType: req.leaveType,
        startDate: req.startDate,
        endDate: req.endDate,
        isFullDay: req.isFullDay,
        totalDays: req.totalDays,
        reason: req.reason,
        priority: req.priority,
        status: req.status,
        reviewedBy: req.reviewedBy,
        reviewDate: req.reviewDate,
        reviewComments: req.reviewComments,
        isOverdue: req.isOverdue,
        isActive: req.isActive,
        qrPass: getLeaveQrPassResponse(req.qrPass),
        createdAt: req.createdAt
      })),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalRequests / limit),
        totalRequests,
        hasMore: page < Math.ceil(totalRequests / limit)
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/leave/:id/review
// @desc    Review leave request (Approve/Reject/Edit) - HOD/Principal/Admin/Coordinator
// @access  Private
// @route   PUT /api/requests/leave/:id/reschedule
// @desc    Reschedule leave request (Admin/Principal/Coordinator can reschedule approved requests)
// @access  Private
router.put('/leave/:id/reschedule', auth, permit(ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR), async (req, res) => {
  try {
    const { id } = req.params;
    const { startDate, endDate, isFullDay, startTime, endTime, comments } = req.body;
    const reviewerId = req.user.id;

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: 'Start date and end date are required for rescheduling'
      });
    }

    const leaveRequest = await LeaveRequest.findById(id)
      .populate('student', 'department');

    if (!leaveRequest) {
      return res.status(404).json({
        success: false,
        message: 'Leave request not found'
      });
    }

    // Validate dates
    const newStartDate = new Date(startDate);
    const newEndDate = new Date(endDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (newStartDate < today) {
      return res.status(400).json({
        success: false,
        message: 'Rescheduled start date cannot be in the past'
      });
    }

    if (newEndDate < newStartDate) {
      return res.status(400).json({
        success: false,
        message: 'Rescheduled end date cannot be before start date'
      });
    }

    // Update leave request
    leaveRequest.startDate = newStartDate;
    leaveRequest.endDate = newEndDate;
    leaveRequest.isFullDay = isFullDay !== undefined ? isFullDay : leaveRequest.isFullDay;
    if (!isFullDay) {
      leaveRequest.startTime = startTime || leaveRequest.startTime;
      leaveRequest.endTime = endTime || leaveRequest.endTime;
    }
    leaveRequest.reviewComments = comments || leaveRequest.reviewComments;
    leaveRequest.reviewedBy = reviewerId;
    leaveRequest.reviewDate = new Date();

    // Recalculate total days
    const timeDiff = newEndDate.getTime() - newStartDate.getTime();
    const daysDiff = Math.ceil(timeDiff / (1000 * 60 * 60 * 24)) + 1;
    leaveRequest.totalDays = isFullDay ? daysDiff : 0.5;

    await leaveRequest.save();
    await notifyRequest(leaveRequest, 'leave', 'rescheduled', req.user.id);

    res.json({
      success: true,
      message: 'Leave request rescheduled successfully',
      data: leaveRequest
    });
  } catch (error) {
    console.error('Error rescheduling leave request:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

router.put('/leave/:id/review', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { action, comments, startDate, endDate, isFullDay, priority } = req.body;
    const reviewerId = req.user.id;
    const reviewerRole = req.user.role;

    if (!['approve', 'reject', 'edit'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Must be approve, reject, or edit'
      });
    }

    // Find the leave request
    const leaveRequest = await LeaveRequest.findById(id)
      .populate('student', 'department subDepartments batches')
      .populate('student.department', 'name code')
      .populate('student.subDepartments', 'name code')
      .populate('student.batches', 'name code');

    if (!leaveRequest) {
      return res.status(404).json({
        success: false,
        message: 'Leave request not found'
      });
    }

    if (leaveRequest.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Only pending requests can be reviewed'
      });
    }

    // Check if user has authority to review this request
    let hasAuthority = false;

    if (reviewerRole === ROLES.ADMIN || reviewerRole === ROLES.PRINCIPAL) {
      hasAuthority = true;
    } else if (reviewerRole === ROLES.COORDINATOR) {
      hasAuthority = !!await SubDepartment.findOne({
        _id: { $in: leaveRequest.student.subDepartments.map(branch => branch._id || branch) },
        coordinator: reviewerId
      });
    } else if (reviewerRole === ROLES.HOD) {
      const department = await Department.findOne({ 
        _id: leaveRequest.student.department?._id || leaveRequest.student.department,
        hod: reviewerId 
      });
      hasAuthority = !!department;
    } else if (reviewerRole === ROLES.TEACHER) {
      // Check if teacher has authority over this student through assignments
      const teacher = await User.findById(reviewerId);
      const teacherAssignments = teacher?.activeTeachingAssignments || [];
      
      if (teacherAssignments.length > 0) {
        const studentDepartment = leaveRequest.student.department?._id || leaveRequest.student.department;
        const studentSubDepartments = Array.isArray(leaveRequest.student.subDepartments)
          ? leaveRequest.student.subDepartments.map(sd => sd._id || sd)
          : [];
        const studentBatches = Array.isArray(leaveRequest.student.batches)
          ? leaveRequest.student.batches.map(b => b._id || b)
          : [];
        
        // Check if teacher is assigned to any of student's academic entities
        hasAuthority = teacher.isAssignedToDepartment(studentDepartment) ||
                      studentSubDepartments?.some(sdId => teacher.isAssignedToSubDepartment(sdId)) ||
                      studentBatches?.some(bId => teacher.isAssignedToBatch(bId));
      }
      
      // Fallback: Check if they're coordinator of any of the student's sub-departments
      if (!hasAuthority) {
        const studentSubDeptIds = Array.isArray(leaveRequest.student.subDepartments)
          ? leaveRequest.student.subDepartments.map(sd => sd._id || sd)
          : [];
        
        if (studentSubDeptIds.length > 0) {
          const subDepartment = await SubDepartment.findOne({
            _id: { $in: studentSubDeptIds },
            coordinator: reviewerId
          });
          hasAuthority = !!subDepartment;
        }
      }
    }

    if (!hasAuthority) {
      return res.status(403).json({
        success: false,
        message: 'You do not have authority to review this request'
      });
    }

    // Perform the action
    let updatedRequest;
    
    if (action === 'approve') {
      updatedRequest = await leaveRequest.approve(reviewerId, comments);
      
      // Generate QR pass for approved leave request
      if (updatedRequest.status === 'approved' && !updatedRequest.qrPass?.qrCode) {
        const { generateQRPass } = await import('../utils/qrCodeGenerator.js');
        try {
          const qrPassData = await generateQRPass(updatedRequest, 'leave');
          updatedRequest.qrPass = qrPassData;
          await updatedRequest.save();
        } catch (error) {
          console.error('Error generating QR pass for leave request:', error);
          // Don't fail the approval if QR generation fails
        }
      }
    } else if (action === 'reject') {
      updatedRequest = await leaveRequest.reject(reviewerId, comments);
    } else if (action === 'edit') {
      // Edit and approve the request
      if (startDate) leaveRequest.startDate = new Date(startDate);
      if (endDate) leaveRequest.endDate = new Date(endDate);
      if (isFullDay !== undefined) leaveRequest.isFullDay = isFullDay;
      if (priority) leaveRequest.priority = priority;
      
      updatedRequest = await leaveRequest.approve(reviewerId, comments || 'Request edited and approved');
      
      // Generate QR pass for approved leave request
      if (updatedRequest.status === 'approved' && !updatedRequest.qrPass?.qrCode) {
        const { generateQRPass } = await import('../utils/qrCodeGenerator.js');
        try {
          const qrPassData = await generateQRPass(updatedRequest, 'leave');
          updatedRequest.qrPass = qrPassData;
          await updatedRequest.save();
        } catch (error) {
          console.error('Error generating QR pass for leave request:', error);
        }
      }
    }

    await notifyRequest(updatedRequest, 'leave', updatedRequest.status, req.user.id);

    await updatedRequest.populate([
      { path: 'student', select: 'fullName admissionNo' },
      { path: 'requestedBy', select: 'fullName email' },
      { path: 'reviewedBy', select: 'fullName role' }
    ]);

    res.json({
      success: true,
      message: `Leave request ${action}d successfully`,
      leaveRequest: {
        id: updatedRequest._id,
        requestId: updatedRequest.requestId,
        status: updatedRequest.status,
        reviewedBy: updatedRequest.reviewedBy,
        reviewDate: updatedRequest.reviewDate,
        reviewComments: updatedRequest.reviewComments,
        totalDays: updatedRequest.totalDays
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// ==================== VISIT REQUESTS ====================

// @route   POST /api/requests/visit
// @desc    Create visit request (Parents only)
// @access  Private
router.post('/visit', auth, permit(ROLES.PARENT), async (req, res) => {
  try {
    let details = {};
    if (req.body.meetingTargets !== undefined) {
      try { details = parseVisitDetails(req.body); } catch (error) { return res.status(400).json({ success: false, message: error.message }); }
    }
    const {
      visitType,
      preferredDate,
      purpose,
      personToMeetId,
      numberOfVisitors = 1,
      visitors,
      specialRequirements,
      priority = 'medium'
    } = req.body;

    const parentId = req.user.id;
    const parentEmail = req.user.email?.toLowerCase();
    const linkedStudentId = req.user.linkedStudent; // From JWT token

    // Find the student linked to this parent (if visit is student-related)
    let student = null;
    if (req.body.meetingTargets || ['meet_student', 'academic_discussion'].includes(visitType)) {
      // STRICT: Find student ONLY by linkedStudent or guardianEmail (NOT student's own email)
      const normalizedParentEmail = parentEmail?.trim();
      
      // First try using the linkedStudent from JWT token if available
      if (linkedStudentId) {
        student = await Student.findOne({
          _id: linkedStudentId,
          $or: [
            { linkedStudent: parentId },
            { guardianEmail: normalizedParentEmail }
          ]
        })
          .populate('department', 'name code')
          .populate('subDepartments', 'name code')
          .populate('batches', 'name code');
        
        // SECURITY: Verify this is NOT a student's own email
        if (student && student.email && student.email.toLowerCase().trim() === normalizedParentEmail) {
          student = null; // Reject if it's student's own email
        }
      }
      
      // If not found, try by linkedStudent or guardianEmail ONLY
      if (!student) {
        student = await Student.findOne({ 
          linkedStudent: parentId
        })
          .populate('department', 'name code')
          .populate('subDepartments', 'name code')
          .populate('batches', 'name code');
      }
      
      if (!student && normalizedParentEmail) {
        student = await Student.findOne({ 
          guardianEmail: normalizedParentEmail
        })
          .populate('department', 'name code')
          .populate('subDepartments', 'name code')
          .populate('batches', 'name code');
        
        // SECURITY: Verify this is NOT a student's own email
        if (student && student.email && student.email.toLowerCase().trim() === normalizedParentEmail) {
          student = null; // Reject if it's student's own email
        }
      }

      if (!student) {
        return res.status(404).json({
          success: false,
          message: 'No student found linked to your account for this type of visit. Only parent emails (stored in "Parent Email" field) can access parent portal.'
        });
      }
      
      // SECURITY CHECK: Verify the student is linked to this parent
      if (student.linkedStudent && student.linkedStudent.toString() !== parentId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. This student is linked to a different parent account.'
        });
      }
    }

    // Validate preferred date
    const visitDate = new Date(preferredDate);
    if (!preferredDate || Number.isNaN(visitDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Select a valid visit date' });
    }
    if (buildIndiaDateTime(preferredDate, '23:59') < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Visit date cannot be in the past'
      });
    }

    // Validate person to meet exists
    if (personToMeetId) {
      const personToMeet = await User.findById(personToMeetId);
      if (!personToMeet) {
        return res.status(400).json({
          success: false,
          message: 'Person to meet not found'
        });
      }
    }

    // Generate unique request ID
    const requestId = await VisitRequest.generateRequestId();

    // Create visit request
    const visitRequest = await VisitRequest.create({
      requestId,
      requestedBy: parentId,
      student: student?._id,
      visitType,
      preferredDate: visitDate,
      purpose,
      personToMeet: personToMeetId,
      numberOfVisitors,
      visitors: visitors || [{ 
        name: req.user.fullName, 
        relationship: 'parent',
        phone: req.user.phone 
      }],
      specialRequirements,
      priority,
      ...details
    });

    await notifyRequest(visitRequest, 'visit', 'submitted', req.user.id);

    // Populate the response
    await visitRequest.populate([
      { path: 'student', select: 'fullName admissionNo' },
      { path: 'requestedBy', select: 'fullName email phone' },
      { path: 'personToMeet', select: 'fullName role' }
    ]);

    res.status(201).json({
      success: true,
      message: 'Visit request submitted successfully',
      visitRequest: {
        id: visitRequest._id,
        requestId: visitRequest.requestId,
        student: visitRequest.student ? {
          name: visitRequest.student.fullName,
          studentId: visitRequest.student.admissionNo
        } : null,
        visitType: visitRequest.visitType,
        preferredDate: visitRequest.preferredDate,
        preferredStartTime: visitRequest.preferredStartTime,
        preferredEndTime: visitRequest.preferredEndTime,
        purpose: visitRequest.purpose,
        personToMeet: visitRequest.personToMeet,
        numberOfVisitors: visitRequest.numberOfVisitors,
        priority: visitRequest.priority,
        status: visitRequest.status,
        createdAt: visitRequest.createdAt
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   GET /api/requests/visit
// @desc    Get visit requests (Parents see their own, others see based on authority)
// @access  Private
router.get('/visit', auth, async (req, res) => {
  try {
    const { status, date, academicYear, page = 1, limit = 10, requestId } = req.query;
    const userId = req.user.id;
    const userRole = req.user.role;

    let query = {};
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !/^[a-z0-9-]{1,60}$/i.test(requestId)) {
        return res.status(400).json({ success: false, message: 'Invalid request reference.' });
      }
      query.requestId = requestId;
    }

    // Filter based on user role
    if (userRole === ROLES.PARENT) {
      Object.assign(query, await parentLeaveScope(req.user, true));
    } else if (userRole === ROLES.ADMIN || userRole === ROLES.PRINCIPAL) {
      // Can see all requests
    } else if (userRole === ROLES.COORDINATOR) {
      // Can see requests for students in their sub-departments or direct meetings
      const subDepartments = await SubDepartment.find({ coordinator: userId }).select('_id');
      if (subDepartments.length > 0) {
        const subDeptIds = subDepartments.map(sd => sd._id);
        const students = await Student.find({ 
          subDepartments: { $in: subDeptIds }
        }).select('_id');
        query.$or = [
          { student: { $in: students.map(s => s._id) } },
          { personToMeet: userId }
        ];
      } else {
        query.personToMeet = userId;
      }
    } else if (userRole === ROLES.HOD) {
      // Can see requests for students in their department or direct meetings
      const department = await Department.findOne({ hod: userId });
      if (department) {
        const students = await Student.find({ department: department._id }).select('_id');
        query.$or = [
          { student: { $in: students.map(s => s._id) } },
          { personToMeet: userId }
        ];
      } else {
        query.personToMeet = userId;
      }
    } else if (userRole === ROLES.TEACHER) {
      // Can see their own meetings or students they're assigned to
      const teacher = await User.findById(userId);
      const teacherAssignments = teacher?.activeTeachingAssignments || [];
      
      if (teacherAssignments.length > 0) {
        const assignedBatchIds = teacher.assignedBatches;
        const assignedDepartmentIds = teacher.assignedDepartments;
        const assignedSubDepartmentIds = teacher.assignedSubDepartments;
        
        // Find students in assigned batches, departments, or sub-departments
        const students = await Student.find({
          $or: [
            { department: { $in: assignedDepartmentIds } },
            { subDepartments: { $in: assignedSubDepartmentIds } },
            { batches: { $in: assignedBatchIds } }
          ]
        }).select('_id');
        
        query.$or = [
          { student: { $in: students.map(s => s._id) } },
          { personToMeet: userId }
        ];
      } else {
        // Fallback: Check if they're a coordinator of any sub-department (legacy)
        const subDepartment = await SubDepartment.findOne({ coordinator: userId });
        if (subDepartment) {
          const students = await Student.find({ 
            subDepartments: subDepartment._id
          }).select('_id');
          query.$or = [
            { student: { $in: students.map(s => s._id) } },
            { personToMeet: userId }
          ];
        } else {
          query.personToMeet = userId;
        }
      }
    }

    // Apply additional filters
    if (status) {
      query.status = status;
    }

    if (date) {
      const filterDate = new Date(date);
      const startOfDay = new Date(filterDate.setHours(0, 0, 0, 0));
      const endOfDay = new Date(filterDate.setHours(23, 59, 59, 999));
      query.preferredDate = { $gte: startOfDay, $lte: endOfDay };
    }

    // Filter by academic year if provided
    let visitRequests;
    if (academicYear && academicYear !== 'all') {
      // Get all requests first, then filter by academic year
      const allRequests = await VisitRequest.find(query)
        .populate([
          { 
            path: 'student', 
            select: 'fullName admissionNo department subDepartments batches', 
            populate: [
              { path: 'department', select: 'name code' },
              { path: 'subDepartments', select: 'name code' },
              { path: 'batches', select: 'name code' }
            ]
          },
          { path: 'requestedBy', select: 'fullName email phone' },
          { path: 'personToMeet', select: 'fullName role' },
          { path: 'reviewedBy', select: 'fullName role' }
        ])
        .sort({ createdAt: -1 });
      
      // Filter by academic year based on preferredDate
      visitRequests = allRequests.filter(req => {
        const reqAcademicYear = getAcademicYearFromDate(req.preferredDate);
        return reqAcademicYear === academicYear;
      });
      
      // Apply pagination manually
      const totalRequests = visitRequests.length;
      const startIndex = (page - 1) * limit;
      visitRequests = visitRequests.slice(startIndex, startIndex + parseInt(limit));
      
      return res.json({
        success: true,
        data: visitRequests.map(req => ({
          id: req._id,
          requestId: req.requestId,
          student: req.student ? {
            name: req.student.fullName,
            studentId: req.student.admissionNo,
            department: req.student.department?._id || req.student.department,
            activeBatches: Array.isArray(req.student.batches) ? req.student.batches : [],
            activeSubDepartments: Array.isArray(req.student.subDepartments) ? req.student.subDepartments : []
          } : null,
          requestedBy: req.requestedBy,
          visitType: req.visitType,
          meetingTargets: req.meetingTargets,
          wantsShortOuting: req.wantsShortOuting, vehicleDetails: req.vehicleDetails,
          preferredDate: req.preferredDate,
          preferredStartTime: req.preferredStartTime,
          preferredEndTime: req.preferredEndTime,
          approvedDate: req.approvedDate,
          approvedStartTime: req.approvedStartTime,
          approvedEndTime: req.approvedEndTime,
          approvedVenue: req.approvedVenue,
          purpose: req.purpose,
          personToMeet: req.personToMeet,
          numberOfVisitors: req.numberOfVisitors,
          visitors: req.visitors,
          priority: req.priority,
          status: req.status,
          reviewedBy: req.reviewedBy,
          reviewDate: req.reviewDate,
          reviewComments: req.reviewComments,
          isToday: req.isToday,
          isOverdue: req.isOverdue,
          qrPass: getVisitQrPassResponse(req),
          createdAt: req.createdAt
        })),
        pagination: {
          currentPage: parseInt(page),
          totalPages: Math.ceil(totalRequests / limit),
          totalRequests,
          hasMore: page < Math.ceil(totalRequests / limit)
        }
      });
    }

    const totalRequests = await VisitRequest.countDocuments(query);
    visitRequests = await VisitRequest.find(query)
      .populate([
        { 
          path: 'student', 
          select: 'fullName admissionNo department subDepartments batches', 
          populate: [
            { path: 'department', select: 'name code' },
            { path: 'subDepartments', select: 'name code' },
            { path: 'batches', select: 'name code' }
          ]
        },
        { path: 'requestedBy', select: 'fullName email phone' },
        { path: 'personToMeet', select: 'fullName role' },
        { path: 'reviewedBy', select: 'fullName role' }
      ])
      .sort({ createdAt: -1 })
      .limit(limit * 1)
      .skip((page - 1) * limit);

    res.json({
      success: true,
      data: visitRequests.map(req => ({
        id: req._id,
        requestId: req.requestId,
        student: req.student ? {
          name: req.student.fullName,
          studentId: req.student.admissionNo,
          department: req.student.department?._id || req.student.department,
          activeBatches: Array.isArray(req.student.batches) ? req.student.batches : [],
          activeSubDepartments: Array.isArray(req.student.subDepartments) ? req.student.subDepartments : []
        } : null,
        requestedBy: req.requestedBy,
        visitType: req.visitType,
        meetingTargets: req.meetingTargets,
        wantsShortOuting: req.wantsShortOuting, vehicleDetails: req.vehicleDetails,
        preferredDate: req.preferredDate,
        preferredStartTime: req.preferredStartTime,
        preferredEndTime: req.preferredEndTime,
        approvedDate: req.approvedDate,
        approvedStartTime: req.approvedStartTime,
        approvedEndTime: req.approvedEndTime,
        approvedVenue: req.approvedVenue,
        purpose: req.purpose,
        personToMeet: req.personToMeet,
        numberOfVisitors: req.numberOfVisitors,
        visitors: req.visitors,
        priority: req.priority,
        status: req.status,
        reviewedBy: req.reviewedBy,
        reviewDate: req.reviewDate,
        reviewComments: req.reviewComments,
        isToday: req.isToday,
        isOverdue: req.isOverdue,
        qrPass: getVisitQrPassResponse(req),
        createdAt: req.createdAt
      })),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalRequests / limit),
        totalRequests,
        hasMore: page < Math.ceil(totalRequests / limit)
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/visit/:id/review
// @desc    Review visit request (Approve/Reject/Edit) - HOD/Principal/Admin/Coordinator
// @access  Private
router.put('/visit/:id/review', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { 
      action, 
      comments, 
      approvedDate, 
      approvedStartTime, 
      approvedEndTime, 
      approvedVenue,
      priority 
    } = req.body;
    const reviewerId = req.user.id;
    const reviewerRole = req.user.role;

    if (!['approve', 'reject', 'edit'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Must be approve, reject, or edit'
      });
    }

    // Find the visit request
    const visitRequest = await VisitRequest.findById(id)
      .populate('student', 'department subDepartments batches')
      .populate('student.department', 'name code')
      .populate('student.subDepartments', 'name code')
      .populate('student.batches', 'name code');

    if (!visitRequest) {
      return res.status(404).json({
        success: false,
        message: 'Visit request not found'
      });
    }

    if (visitRequest.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Only pending requests can be reviewed'
      });
    }

    // Check if user has authority to review this request
    let hasAuthority = false;

    if (reviewerRole === ROLES.ADMIN || reviewerRole === ROLES.PRINCIPAL) {
      hasAuthority = true;
    } else if (reviewerRole === ROLES.COORDINATOR) {
      hasAuthority = String(visitRequest.personToMeet?._id || visitRequest.personToMeet) === reviewerId ||
        !!(visitRequest.student && await Student.exists({ _id: visitRequest.student._id, ...await staffStudentScope(req.user) }));
    } else if (reviewerRole === ROLES.HOD) {
      // Can approve if it's their department or if they're the person to meet
      if (visitRequest.personToMeet?.toString() === reviewerId) {
        hasAuthority = true;
      } else if (visitRequest.student) {
        const department = await Department.findOne({ 
          _id: visitRequest.student.department?._id || visitRequest.student.department,
          hod: reviewerId 
        });
        hasAuthority = !!department;
      }
    } else if (reviewerRole === ROLES.TEACHER) {
      // Can approve if they're the person to meet or coordinator of student's sub-department
      if (visitRequest.personToMeet?.toString() === reviewerId) {
        hasAuthority = true;
      } else if (visitRequest.student) {
        // Check if teacher has authority over this student through assignments
        const teacher = await User.findById(reviewerId);
        const teacherAssignments = teacher?.activeTeachingAssignments || [];
        
        if (teacherAssignments.length > 0) {
          const studentDepartment = visitRequest.student.department?._id || visitRequest.student.department;
          const studentSubDepartments = Array.isArray(visitRequest.student.subDepartments)
            ? visitRequest.student.subDepartments.map(sd => sd._id || sd)
            : [];
          const studentBatches = Array.isArray(visitRequest.student.batches)
            ? visitRequest.student.batches.map(b => b._id || b)
            : [];
          
          // Check if teacher is assigned to any of student's academic entities
          hasAuthority = teacher.isAssignedToDepartment(studentDepartment) ||
                        studentSubDepartments?.some(sdId => teacher.isAssignedToSubDepartment(sdId)) ||
                        studentBatches?.some(bId => teacher.isAssignedToBatch(bId));
        }
        
        // Fallback: Check if they're coordinator of any of the student's sub-departments
        if (!hasAuthority) {
          const studentSubDeptIds = Array.isArray(visitRequest.student.subDepartments)
            ? visitRequest.student.subDepartments.map(sd => sd._id || sd)
            : [];
          
          if (studentSubDeptIds?.length > 0) {
            const subDepartment = await SubDepartment.findOne({
              _id: { $in: studentSubDeptIds },
              coordinator: reviewerId
            });
            hasAuthority = !!subDepartment;
          }
        }
      }
    }

    if (!hasAuthority) {
      return res.status(403).json({
        success: false,
        message: 'You do not have authority to review this request'
      });
    }

    // Perform the action
    let updatedRequest;
    
    if (action !== 'reject') {
      const date = approvedDate || visitRequest.preferredDate;
      const start = approvedStartTime || visitRequest.preferredStartTime;
      const end = approvedEndTime || visitRequest.preferredEndTime;
      const time = /^([01]\d|2[0-3]):[0-5]\d$/;
      if (!time.test(start || '') || !time.test(end || '') || end <= start ||
          !buildIndiaDateTime(date, start) || buildIndiaDateTime(date, start) < new Date()) {
        return res.status(400).json({ success: false, message: 'Select a valid future visit time in IST before approving' });
      }
    }
    if (action === 'approve') {
      const approvedDateTime = {
        date: approvedDate ? new Date(approvedDate) : visitRequest.preferredDate,
        startTime: approvedStartTime || visitRequest.preferredStartTime,
        endTime: approvedEndTime || visitRequest.preferredEndTime
      };
      
      updatedRequest = await visitRequest.approve(
        reviewerId, 
        approvedDateTime, 
        approvedVenue, 
        comments
      );
      
      // Generate QR pass for approved visit request
      if (updatedRequest.status === 'approved' && !updatedRequest.qrPass?.qrCode) {
        const { generateQRPass } = await import('../utils/qrCodeGenerator.js');
        try {
          const qrPassData = await generateQRPass(updatedRequest, 'visit');
          updatedRequest.qrPass = qrPassData;
          await updatedRequest.save();
        } catch (error) {
          console.error('Error generating QR pass for visit request:', error);
          // Don't fail the approval if QR generation fails
        }
      }
    } else if (action === 'reject') {
      updatedRequest = await visitRequest.reject(reviewerId, comments);
    } else if (action === 'edit') {
      // Edit and approve the request
      if (priority) visitRequest.priority = priority;
      
      const approvedDateTime = {
        date: approvedDate ? new Date(approvedDate) : visitRequest.preferredDate,
        startTime: approvedStartTime || visitRequest.preferredStartTime,
        endTime: approvedEndTime || visitRequest.preferredEndTime
      };
      
      updatedRequest = await visitRequest.approve(
        reviewerId, 
        approvedDateTime, 
        approvedVenue, 
        comments || 'Request edited and approved'
      );
      
      // Generate QR pass for approved visit request
      if (updatedRequest.status === 'approved' && !updatedRequest.qrPass?.qrCode) {
        const { generateQRPass } = await import('../utils/qrCodeGenerator.js');
        try {
          const qrPassData = await generateQRPass(updatedRequest, 'visit');
          updatedRequest.qrPass = qrPassData;
          await updatedRequest.save();
        } catch (error) {
          console.error('Error generating QR pass for visit request:', error);
        }
      }
    }

    await notifyRequest(updatedRequest, 'visit', updatedRequest.status, req.user.id);

    await updatedRequest.populate([
      { path: 'student', select: 'fullName admissionNo' },
      { path: 'requestedBy', select: 'fullName email' },
      { path: 'reviewedBy', select: 'fullName role' }
    ]);

    res.json({
      success: true,
      message: `Visit request ${action}d successfully`,
      visitRequest: {
        id: updatedRequest._id,
        requestId: updatedRequest.requestId,
        status: updatedRequest.status,
        reviewedBy: updatedRequest.reviewedBy,
        reviewDate: updatedRequest.reviewDate,
        reviewComments: updatedRequest.reviewComments,
        approvedDate: updatedRequest.approvedDate,
        approvedStartTime: updatedRequest.approvedStartTime,
        approvedEndTime: updatedRequest.approvedEndTime,
        approvedVenue: updatedRequest.approvedVenue
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   GET /api/requests/dashboard
// @desc    Get dashboard summary for requests
// @access  Private
router.get('/dashboard', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;

    let leaveQuery = {};
    let visitQuery = {};

    // Filter based on user role (same logic as individual routes)
    if (userRole === ROLES.PARENT) {
      Object.assign(leaveQuery, await parentLeaveScope(req.user));
      Object.assign(visitQuery, await parentLeaveScope(req.user, true));
    } else if (userRole === ROLES.ADMIN || userRole === ROLES.PRINCIPAL) {
      // Can see all requests
    } else if (userRole === ROLES.COORDINATOR) {
      // Can see requests for students in their sub-departments or direct meetings
      const subDepartments = await SubDepartment.find({ coordinator: userId }).select('_id');
      if (subDepartments.length > 0) {
        const subDeptIds = subDepartments.map(sd => sd._id);
        const students = await Student.find({ 
          subDepartments: { $in: subDeptIds }
        }).select('_id');
        const studentIds = students.map(s => s._id);
        leaveQuery.student = { $in: studentIds };
        visitQuery.$or = [
          { student: { $in: studentIds } },
          { personToMeet: userId }
        ];
      } else {
        leaveQuery.student = { $in: [] };
        visitQuery.personToMeet = userId;
      }
    } else if (userRole === ROLES.HOD) {
      const department = await Department.findOne({ hod: userId });
      if (department) {
        const students = await Student.find({ department: department._id }).select('_id');
        const studentIds = students.map(s => s._id);
        leaveQuery.student = { $in: studentIds };
        visitQuery.$or = [
          { student: { $in: studentIds } },
          { personToMeet: userId }
        ];
      } else {
        visitQuery.personToMeet = userId;
      }
    } else if (userRole === ROLES.TEACHER) {
      const teacher = await User.findById(userId);
      const teacherAssignments = teacher?.activeTeachingAssignments || [];
      
      if (teacherAssignments.length > 0) {
        const assignedBatchIds = teacher.assignedBatches;
        const assignedDepartmentIds = teacher.assignedDepartments;
        const assignedSubDepartmentIds = teacher.assignedSubDepartments;
        
        // Find students in assigned batches, departments, or sub-departments
        const students = await Student.find({
          $or: [
            { department: { $in: assignedDepartmentIds } },
            { subDepartments: { $in: assignedSubDepartmentIds } },
            { batches: { $in: assignedBatchIds } }
          ]
        }).select('_id');
        
        const studentIds = students.map(s => s._id);
        leaveQuery.student = { $in: studentIds };
        visitQuery.$or = [
          { student: { $in: studentIds } },
          { personToMeet: userId }
        ];
      } else {
        // Fallback: Check if they're a coordinator of any sub-department (legacy)
        const subDepartment = await SubDepartment.findOne({ coordinator: userId });
        if (subDepartment) {
          const students = await Student.find({ 
            subDepartments: subDepartment._id
          }).select('_id');
          const studentIds = students.map(s => s._id);
          leaveQuery.student = { $in: studentIds };
          visitQuery.$or = [
            { student: { $in: studentIds } },
            { personToMeet: userId }
          ];
        } else {
          visitQuery.personToMeet = userId;
        }
      }
    }

    // Get counts for different statuses
    const [
      pendingLeaveRequests,
      approvedLeaveRequests,
      rejectedLeaveRequests,
      pendingVisitRequests,
      approvedVisitRequests,
      rejectedVisitRequests,
      todaysVisits,
      overdueLeaveRequests,
      overdueVisitRequests
    ] = await Promise.all([
      LeaveRequest.countDocuments({ ...leaveQuery, status: 'pending' }),
      LeaveRequest.countDocuments({ ...leaveQuery, status: 'approved' }),
      LeaveRequest.countDocuments({ ...leaveQuery, status: 'rejected' }),
      VisitRequest.countDocuments({ ...visitQuery, status: 'pending' }),
      VisitRequest.countDocuments({ ...visitQuery, status: 'approved' }),
      VisitRequest.countDocuments({ ...visitQuery, status: 'rejected' }),
      VisitRequest.getTodaysVisits(),
      LeaveRequest.find({ ...leaveQuery, status: 'pending' })
        .where('startDate').lt(new Date())
        .countDocuments(),
      VisitRequest.find({ ...visitQuery, status: 'pending' })
        .where('preferredDate').lt(new Date())
        .countDocuments()
    ]);

    // Recent requests (last 5 of each type)
    const [recentLeaveRequests, recentVisitRequests] = await Promise.all([
      LeaveRequest.find(leaveQuery)
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName')
        .sort({ createdAt: -1 })
        .limit(5),
      VisitRequest.find(visitQuery)
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName')
        .sort({ createdAt: -1 })
        .limit(5)
    ]);

    res.json({
      success: true,
      dashboard: {
        summary: {
          leaveRequests: {
            pending: pendingLeaveRequests,
            approved: approvedLeaveRequests,
            rejected: rejectedLeaveRequests,
            overdue: overdueLeaveRequests
          },
          visitRequests: {
            pending: pendingVisitRequests,
            approved: approvedVisitRequests,
            rejected: rejectedVisitRequests,
            overdue: overdueVisitRequests,
            todaysCount: todaysVisits.length
          }
        },
        todaysVisits: todaysVisits.slice(0, 10), // Limit to 10 for dashboard
        recentActivity: {
          leaveRequests: recentLeaveRequests.map(req => ({
            id: req._id,
            requestId: req.requestId,
            student: req.student?.fullName,
            requestedBy: req.requestedBy?.fullName,
            type: req.leaveType,
            status: req.status,
            createdAt: req.createdAt
          })),
          visitRequests: recentVisitRequests.map(req => ({
            id: req._id,
            requestId: req.requestId,
            student: req.student?.fullName,
            requestedBy: req.requestedBy?.fullName,
            type: req.visitType,
            status: req.status,
            createdAt: req.createdAt
          }))
        }
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/leave/:id/cancel
// @desc    Cancel leave request (Parent only, only pending requests)
// @access  Private
router.put('/leave/:id/cancel', auth, permit(ROLES.PARENT), async (req, res) => {
  try {
    const { id } = req.params;
    const parentId = req.user.id;

    const leaveRequest = await LeaveRequest.findOne({
      _id: id,
      ...await parentLeaveScope(req.user),
      status: 'pending'
    });

    if (!leaveRequest) {
      return res.status(404).json({
        success: false,
        message: 'Leave request not found or cannot be cancelled'
      });
    }

    await leaveRequest.cancel();
    await notifyRequest(leaveRequest, 'leave', 'cancelled', req.user.id);

    res.json({
      success: true,
      message: 'Leave request cancelled successfully'
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/visit/:id/reschedule
// @desc    Reschedule visit request (Admin/Principal/Coordinator can reschedule approved requests)
// @access  Private
router.put('/visit/:id/reschedule', auth, permit(ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR), async (req, res) => {
  try {
    const { id } = req.params;
    const { preferredDate, preferredStartTime, preferredEndTime, comments } = req.body;
    const reviewerId = req.user.id;

    if (!preferredDate) {
      return res.status(400).json({
        success: false,
        message: 'Preferred date is required for rescheduling'
      });
    }

    const visitRequest = await VisitRequest.findById(id);

    if (!visitRequest) {
      return res.status(404).json({
        success: false,
        message: 'Visit request not found'
      });
    }

    // Validate date
    const newDate = new Date(preferredDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (newDate < today) {
      return res.status(400).json({
        success: false,
        message: 'Rescheduled visit date cannot be in the past'
      });
    }

    // Update visit request
    visitRequest.preferredDate = newDate;
    if (preferredStartTime) visitRequest.preferredStartTime = preferredStartTime;
    if (preferredEndTime) visitRequest.preferredEndTime = preferredEndTime;
    visitRequest.reviewComments = comments || visitRequest.reviewComments;
    visitRequest.reviewedBy = reviewerId;
    visitRequest.reviewDate = new Date();
    visitRequest.status = 'pending'; // Reset to pending after reschedule

    await visitRequest.save();
    await notifyRequest(visitRequest, 'visit', 'rescheduled', req.user.id);

    res.json({
      success: true,
      message: 'Visit request rescheduled successfully',
      data: visitRequest
    });
  } catch (error) {
    console.error('Error rescheduling visit request:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/visit/:id/cancel
// @desc    Cancel visit request (Parent only, only pending requests)
// @access  Private
router.put('/visit/:id/cancel', auth, permit(ROLES.PARENT), async (req, res) => {
  try {
    const { id } = req.params;
    const parentId = req.user.id;

    const visitRequest = await VisitRequest.findOne({
      _id: id,
      requestedBy: parentId,
      status: 'pending'
    });

    if (!visitRequest) {
      return res.status(404).json({
        success: false,
        message: 'Visit request not found or cannot be cancelled'
      });
    }

    visitRequest.status = 'cancelled';
    await visitRequest.save();
    await notifyRequest(visitRequest, 'visit', 'cancelled', req.user.id);

    res.json({
      success: true,
      message: 'Visit request cancelled successfully'
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
});

// ==================== QR CODE VERIFICATION (SECURITY) ====================

// @route   GET /api/requests/gate/inside-visitors
// @desc    Current approved visitors checked in but not checked out
// @access  Private (Admin, Principal, Coordinator, Security, Caretaker)
router.get('/gate/inside-visitors', auth, permit(...GATE_ROLES), async (req, res) => {
  try {
    const visitors = await VisitRequest.find({
      status: { $in: ['approved', 'completed'] },
      'qrPass.entryTime': { $ne: null },
      'qrPass.exitTime': null,
      $nor: [{ 'qrPass.childOutTime': { $type: 'date' }, 'qrPass.childReturnTime': null }]
    })
      .populate('student', 'fullName admissionNo')
      .populate('requestedBy', 'fullName email phone')
      .populate('personToMeet', 'fullName role')
      .sort({ 'qrPass.entryTime': -1 });

    const leaveParents = await LeaveRequest.find({
      status: 'approved',
      'qrPass.entryTime': { $ne: null },
      'qrPass.childOutTime': null
    })
      .populate('student', 'fullName admissionNo')
      .populate('requestedBy', 'fullName email phone')
      .sort({ 'qrPass.entryTime': -1 });

    res.json({
      success: true,
      data: [
        ...leaveParents.map(request => ({
          id: request._id,
          requestId: request.requestId,
          type: 'leave',
          gateStatus: getLeaveGateStatus(request),
          parent: requestParentContact(request),
          student: request.student ? {
            name: request.student.fullName,
            admissionNo: request.student.admissionNo
          } : null,
          leaveType: request.leaveType,
          purpose: request.reason,
          startDate: request.startDate,
          endDate: request.endDate,
          entryTime: request.qrPass.entryTime,
          childExitApprovedAt: request.qrPass.childExitApprovedAt
        })),
        ...visitors.map(request => ({
        id: request._id,
        requestId: request.requestId,
        type: 'visit',
        gateStatus: getVisitGateStatus(request),
        parent: requestParentContact(request),
        student: request.student ? {
          name: request.student.fullName,
          admissionNo: request.student.admissionNo
        } : null,
        visitType: request.visitType,
        purpose: request.purpose,
        approvedDate: request.approvedDate || request.preferredDate,
        approvedStartTime: request.approvedStartTime || request.preferredStartTime,
        approvedEndTime: request.approvedEndTime || request.preferredEndTime,
        approvedVenue: request.approvedVenue,
        entryTime: request.qrPass.entryTime,
        wantsShortOuting: request.wantsShortOuting,
        childExitApprovedAt: request.qrPass.childExitApprovedAt,
        childOutTime: request.qrPass.childOutTime,
        childReturnTime: request.qrPass.childReturnTime,
        personToMeet: request.personToMeet ? {
          name: request.personToMeet.fullName,
          role: request.personToMeet.role
        } : null
      }))
      ]
    });
  } catch (error) {
    console.error('Error fetching inside visitors:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching inside visitors',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/gate/visit/:id/checkout
// @desc    Check out an inside visitor from the gate panel
// @access  Private (Admin, Principal, Coordinator, Security, Caretaker)
router.put('/gate/visit/:id/checkout', auth, permit(...GATE_ROLES), async (req, res) => {
  try {
    const request = await VisitRequest.findById(req.params.id)
      .populate('student', 'fullName admissionNo')
      .populate('requestedBy', 'fullName email phone');

    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Visit request not found'
      });
    }

    if (!request.qrPass?.entryTime) {
      return res.status(400).json({
        success: false,
        message: 'Visitor has not checked in yet'
      });
    }

    if (request.qrPass?.exitTime) {
      return res.status(400).json({
        success: false,
        message: 'Visitor has already checked out',
        exitTime: request.qrPass.exitTime
      });
    }

    if (request.wantsShortOuting && request.qrPass.childOutTime && !request.qrPass.childReturnTime) {
      return res.status(400).json({ success: false, message: 'Student must return before the visitor can check out' });
    }

    const now = new Date();
    if (!await recordVisitCheckout(request, req.user.id, now)) {
      return res.status(409).json({ success: false, message: 'The gate record changed. Refresh the visitor list.' });
    }

    res.json({
      success: true,
      message: 'Visitor checked out successfully',
      request: {
        requestId: request.requestId,
        entryTime: request.qrPass.entryTime,
        exitTime: request.qrPass.exitTime,
        parent: requestParentContact(request),
        student: request.student ? {
          name: request.student.fullName,
          admissionNo: request.student.admissionNo
        } : null
      }
    });
  } catch (error) {
    console.error('Error checking out visitor:', error);
    res.status(500).json({
      success: false,
      message: 'Error checking out visitor',
      error: error.message
    });
  }
});

// @route   PUT /api/requests/gate/visit/:id/approve-child-exit
// @desc    Approve a separate child exit and return pass for a short visit outing
// @access  Private (Admin, Principal, Coordinator)
router.put('/gate/visit/:id/approve-child-exit', auth, permit(...CHILD_EXIT_APPROVERS), async (req, res) => {
  try {
    const { expectedDropDate, expectedDropTime, notes } = req.body;
    const request = await VisitRequest.findById(req.params.id)
      .populate('student', 'fullName admissionNo')
      .populate('requestedBy', 'fullName email phone');

    if (!request) return res.status(404).json({ success: false, message: 'Visit request not found' });
    if (request.status !== 'approved') return res.status(400).json({ success: false, message: 'Visit request is not approved' });
    if (!request.wantsShortOuting) return res.status(400).json({ success: false, message: 'This visit does not include a student outing request' });
    if (!request.qrPass?.entryTime) return res.status(400).json({ success: false, message: 'Visitor must enter the gate before child exit can be approved' });
    if (request.qrPass?.childOutTime) return res.status(400).json({ success: false, message: 'Student has already left for this visit outing' });

    const expectedDropAt = expectedDropDate && expectedDropTime
      ? buildIndiaDateTime(expectedDropDate, expectedDropTime)
      : null;
    if (!expectedDropAt || expectedDropAt <= new Date()) {
      return res.status(400).json({ success: false, message: 'Choose a future return date and time' });
    }

    request.qrPass.expectedDropAt = expectedDropAt;
    const { generateQRPass } = await import('../utils/qrCodeGenerator.js');
    if (!request.qrPass.childExitPass?.qrData) {
      request.qrPass.childExitPass = await generateQRPass(request, 'visit', { phase: 'child_exit' });
    }
    if (!request.qrPass.childReturnPass?.qrData) {
      request.qrPass.childReturnPass = await generateQRPass(request, 'visit', { phase: 'child_return' });
    }

    request.qrPass.childExitApprovedAt = request.qrPass.childExitApprovedAt || new Date();
    request.qrPass.childExitApprovedBy = request.qrPass.childExitApprovedBy || req.user.id;
    request.qrPass.childExitNotes = String(notes || request.qrPass.childExitNotes || '').trim().slice(0, 300);
    await request.save();

    res.json({
      success: true,
      message: 'Student outing approved. Separate child exit and return passes are now available.',
      request: {
        requestId: request.requestId,
        gateStatus: getVisitGateStatus(request),
        qrPass: getVisitQrPassResponse(request),
        parent: requestParentContact(request),
        student: request.student ? { name: request.student.fullName, admissionNo: request.student.admissionNo } : null
      }
    });
  } catch (error) {
    console.error('Error approving visit child exit:', error);
    res.status(500).json({ success: false, message: 'Error approving student outing', error: error.message });
  }
});

// @route   PUT /api/requests/gate/leave/:id/approve-child-exit
// @desc    Approve the child outgoing pass after parent has entered the gate
// @access  Private (Admin, Principal, Coordinator)
router.put('/gate/leave/:id/approve-child-exit', auth, permit(...CHILD_EXIT_APPROVERS), async (req, res) => {
  try {
    const { expectedDropDate, expectedDropTime, notes } = req.body;
    const request = await LeaveRequest.findById(req.params.id)
      .populate('student', 'fullName admissionNo')
      .populate('requestedBy', 'fullName email phone');

    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Leave request not found'
      });
    }

    if (request.status !== 'approved') {
      return res.status(400).json({
        success: false,
        message: 'Leave request is not approved'
      });
    }

    if (!request.qrPass?.entryTime) {
      return res.status(400).json({
        success: false,
        message: 'Parent must enter the gate before child exit can be approved'
      });
    }

    if (request.qrPass?.childOutTime) {
      return res.status(400).json({
        success: false,
        message: 'Child has already been checked out for this leave'
      });
    }

    const expectedDropAt = getLeaveExpectedDropAt(request, expectedDropDate, expectedDropTime);
    if (!expectedDropAt) {
      return res.status(400).json({
        success: false,
        message: 'Expected drop date and time are required'
      });
    }

    const { generateQRPass } = await import('../utils/qrCodeGenerator.js');
    if (!request.qrPass.childExitPass?.qrData) {
      request.qrPass.childExitPass = await generateQRPass(request, 'leave', { phase: 'child_exit' });
    }
    if (!request.qrPass.childReturnPass?.qrData || request.qrPass.expectedDropAt?.getTime() !== expectedDropAt.getTime()) {
      request.qrPass.childReturnPass = await generateQRPass(request, 'leave', {
        phase: 'child_return', validUntil: new Date(expectedDropAt.getTime() + returnGraceMs)
      });
    }

    request.qrPass.childExitApprovedAt = request.qrPass.childExitApprovedAt || new Date();
    request.qrPass.childExitApprovedBy = request.qrPass.childExitApprovedBy || req.user.id;
    request.qrPass.expectedDropAt = expectedDropAt;
    request.qrPass.childExitNotes = notes || request.qrPass.childExitNotes || '';
    await request.save();

    res.json({
      success: true,
      message: 'Child exit approved. Parent can now show the Child Exit QR from the parent portal.',
      request: {
        requestId: request.requestId,
        gateStatus: getLeaveGateStatus(request),
        expectedDropAt: request.qrPass.expectedDropAt,
        qrPass: getLeaveQrPassResponse(request.qrPass),
        parent: requestParentContact(request),
        student: request.student ? {
          name: request.student.fullName,
          admissionNo: request.student.admissionNo
        } : null
      }
    });
  } catch (error) {
    console.error('Error approving child exit:', error);
    res.status(500).json({
      success: false,
      message: 'Error approving child exit',
      error: error.message
    });
  }
});

router.put('/gate/leave/:id/reissue-return', officeActionAuth, permit(...RETURN_APPROVERS), async (req, res) => {
  try {
    const request = await LeaveRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Leave request not found' });
    const authorized = await canReceiveNotification({ kind: 'leave', action: 'gate_return_blocked', subjectId: request._id }, req.user);
    if (!authorized) return res.status(403).json({ success: false, message: 'This student is outside your assigned scope.' });
    const pass = request.qrPass;
    if (request.status !== 'approved' || !pass?.blockedReturnAt || !pass.childOutTime || pass.childReturnTime) {
      return res.status(409).json({ success: false, message: 'No blocked student return is awaiting authorization.' });
    }
    const now = new Date();
    if (pass.returnOverrideAt && pass.childReturnPass.validUntil > now) {
      return res.json({ success: true, qrPass: getLeaveQrPassResponse(pass) });
    }
    const replacement = await generateQRPass(request, 'leave', {
      phase: 'child_return', validUntil: new Date(now.getTime() + 15 * 60000)
    });
    const updated = await LeaveRequest.findOneAndUpdate(leaveReturnFilter(request), {
      $set: { 'qrPass.childReturnPass': replacement, 'qrPass.returnOverrideAt': now, 'qrPass.returnOverrideBy': req.user.id }
    }, { new: true });
    if (!updated) return res.status(409).json({ success: false, message: 'This return pass has changed. Refresh the request.' });
    res.json({ success: true, qrPass: getLeaveQrPassResponse(updated.qrPass) });
  } catch (error) {
    console.error('Error issuing replacement return pass:', error);
    res.status(500).json({ success: false, message: 'Unable to issue a replacement return pass.' });
  }
});

// @route   POST /api/requests/verify-qr
// @desc    Verify QR code pass (Security/Admin)
// @access  Private (Admin, Principal, Coordinator, Security, Caretaker)
router.post('/verify-qr', auth, permit(...GATE_ROLES), async (req, res) => {
  try {
    const { qrData, action } = req.body; // action: 'entry' or 'exit'
    
    if (!qrData) {
      return res.status(400).json({
        success: false,
        message: 'QR code data is required'
      });
    }

    // Verify QR code
    const verification = verifyQRPass(qrData, { deferExpiry: true });

    if (!verification.valid) {
      return res.status(400).json({
        success: false,
        message: verification.error || 'Invalid QR code',
        valid: false
      });
    }

    const { requestId, type, token, phase = type === 'leave' ? 'parent_entry' : 'gate' } = verification.payload;
    const phases = type === 'leave' ? ['parent_entry', 'child_exit', 'child_return'] : ['gate', 'child_exit', 'child_return'];
    if (!['leave', 'visit'].includes(type) || !phases.includes(phase) ||
      typeof requestId !== 'string' || typeof token !== 'string' || !token) {
      return res.status(400).json({ success: false, message: 'Invalid gate pass.', valid: false });
    }

    // Find the request
    let request = null;
    if (type === 'leave') {
      const tokenQuery = phase === 'child_exit'
        ? { requestId, 'qrPass.childExitPass.passToken': token }
        : phase === 'child_return'
          ? { requestId, 'qrPass.childReturnPass.passToken': token }
          : { requestId, 'qrPass.passToken': token };

      request = await LeaveRequest.findOne(tokenQuery)
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName email phone');
    } else if (type === 'visit') {
      const tokenQuery = phase === 'child_exit'
        ? { requestId, 'qrPass.childExitPass.passToken': token }
        : phase === 'child_return'
          ? { requestId, 'qrPass.childReturnPass.passToken': token }
          : { requestId, 'qrPass.passToken': token };
      request = await VisitRequest.findOne(tokenQuery)
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName email phone')
        .populate('personToMeet', 'fullName role');
    }

    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Request not found or invalid token',
        valid: false
      });
    }

    const scanPass = phase === 'child_exit' ? request.qrPass?.childExitPass :
      phase === 'child_return' ? request.qrPass?.childReturnPass : request.qrPass;
    const leaveReturn = type === 'leave' && phase === 'child_return';
    const now = new Date();
    if (!['approved', 'completed'].includes(request.status) || (type === 'leave' && request.status !== 'approved')) {
      return res.status(400).json({ success: false, message: 'This request is not approved for gate access.', valid: false });
    }
    const checkingOutVisitor = type === 'visit' && phase === 'gate' && action === 'exit' && request.qrPass?.entryTime;
    if (!leaveReturn && !checkingOutVisitor && (!scanPass?.validUntil || now > scanPass.validUntil)) {
      return res.status(400).json({ success: false, message: 'QR pass has expired', valid: false });
    }
    const tokenField = phase === 'child_exit' ? 'qrPass.childExitPass.passToken'
      : phase === 'child_return' ? 'qrPass.childReturnPass.passToken' : 'qrPass.passToken';
    request.$where = {
      status: request.status,
      [tokenField]: token,
      'qrPass.entryTime': request.qrPass.entryTime || null,
      'qrPass.exitTime': request.qrPass.exitTime || null,
      'qrPass.childOutTime': request.qrPass.childOutTime || null,
      'qrPass.childReturnTime': request.qrPass.childReturnTime || null
    };
    let gateAction;
    let returnResult;

    // Handle entry/exit for visit requests
    if (type === 'visit') {
      if (phase === 'child_exit') {
        if (!request.wantsShortOuting) {
          return res.status(400).json({ success: false, message: 'This visit has no approved student outing', valid: true });
        }
        if (!request.qrPass.entryTime) {
          return res.status(400).json({ success: false, message: 'Visitor must enter before the student can go out', valid: true });
        }
        if (request.qrPass.exitTime) {
          return res.status(400).json({ success: false, message: 'The visitor has already checked out.', valid: true });
        }
        if (!request.qrPass.childExitApprovedAt) {
          return res.status(400).json({ success: false, message: 'Student outing has not been approved yet', valid: true });
        }
        if (request.qrPass.childOutTime) {
          return res.status(400).json({ success: false, message: 'Student has already left for this outing', valid: true, usedAt: request.qrPass.childOutTime });
        }
        request.qrPass.childOutTime = now;
        request.gateActors.childOut = req.user.id;
        gateAction = 'gate_exited_together';
        request.qrPass.childExitPass.usedAt = now;
        request.qrPass.childExitPass.usedBy = req.user.id;
      } else if (phase === 'child_return') {
        if (!request.qrPass.childOutTime) {
          return res.status(400).json({ success: false, message: 'Student has not left for this outing yet', valid: true });
        }
        if (request.qrPass.childReturnTime) {
          return res.status(400).json({ success: false, message: 'Student has already returned to Gurukul', valid: true, usedAt: request.qrPass.childReturnTime });
        }
        request.qrPass.childReturnTime = now;
        request.gateActors.childReturn = req.user.id;
        if (request.qrPass.expectedDropAt && now > request.qrPass.expectedDropAt) {
          request.qrPass.childReturnLateByMinutes = Math.ceil((now.getTime() - request.qrPass.expectedDropAt.getTime()) / (60 * 1000));
          request.qrPass.lateReturnNotedAt = now;
        } else {
          request.qrPass.childReturnLateByMinutes = 0;
          request.qrPass.lateReturnNotedAt = null;
        }
        request.qrPass.childReturnPass.usedAt = now;
        request.qrPass.childReturnPass.usedBy = req.user.id;
        gateAction = request.qrPass.childReturnLateByMinutes ? 'gate_returned_late' : 'gate_returned';
      } else if (action === 'entry') {
        const { startsAt, lastEntryAt } = getVisitGateWindow(request);
        if (startsAt && now < startsAt) {
          return res.status(400).json({
            success: false,
            message: `Entry is allowed only after ${formatIndiaDateTime(startsAt)}`,
            valid: true,
            tooEarly: true,
            allowedFrom: startsAt
          });
        }
        if (lastEntryAt && now > lastEntryAt) {
          return res.status(400).json({
            success: false,
            message: `Entry window expired at ${formatIndiaDateTime(lastEntryAt)}`,
            valid: false,
            expiredWindow: true,
            allowedUntil: lastEntryAt
          });
        }
        if (request.qrPass.entryTime) {
          return res.status(400).json({
            success: false,
            message: 'Visitor has already entered',
            valid: true,
            alreadyEntered: true
          });
        }
        request.qrPass.entryTime = now;
        request.gateActors.entry = req.user.id;
        request.qrPass.usedBy = req.user.id;
        request.checkInTime = now;
        gateAction = 'gate_entered';
      } else if (action === 'exit') {
        if (!request.qrPass.entryTime) {
          return res.status(400).json({
            success: false,
            message: 'Visitor has not entered yet',
            valid: true,
            notEntered: true
          });
        }
        if (request.qrPass.exitTime) {
          return res.status(400).json({
            success: false,
            message: 'Visitor has already exited',
            valid: true,
            alreadyExited: true
          });
        }
        if (request.wantsShortOuting && request.qrPass.childOutTime && !request.qrPass.childReturnTime) {
          return res.status(400).json({ success: false, message: 'Student must return before the visitor can check out', valid: true });
        }
        if (!await recordVisitCheckout(request, req.user.id, now)) {
          return res.status(409).json({ success: false, message: 'The gate record changed. Scan again to check the current status.' });
        }
      } else {
        return res.status(400).json({ success: false, message: 'Choose entry or exit', valid: true });
      }
      if (!checkingOutVisitor) await request.save();
    } else if (type === 'leave') {

      if (phase === 'child_exit') {
        if (!request.qrPass.entryTime) {
          return res.status(400).json({
            success: false,
            message: 'Parent must enter the gate before child can go out',
            valid: true
          });
        }
        if (!request.qrPass.childExitApprovedAt) {
          return res.status(400).json({
            success: false,
            message: 'Child exit has not been approved yet',
            valid: true
          });
        }
        if (request.qrPass.childOutTime) {
          return res.status(400).json({
            success: false,
            message: 'Child has already gone out for this leave',
            valid: true,
            usedAt: request.qrPass.childOutTime
          });
        }

        request.qrPass.childOutTime = now;
        request.gateActors.exit = req.user.id;
        request.qrPass.exitTime = now;
        request.qrPass.isUsed = true;
        request.qrPass.usedAt = now;
        request.qrPass.usedBy = req.user.id;
        request.qrPass.childExitPass.usedAt = now;
        request.qrPass.childExitPass.usedBy = req.user.id;
        gateAction = 'gate_exited_together';
      } else if (phase === 'child_return') {
        if (!request.qrPass.childOutTime) {
          return res.status(400).json({
            success: false,
            message: 'Child has not been checked out for this leave yet',
            valid: true
          });
        }
        if (request.qrPass.childReturnTime) {
          return res.status(400).json({
            success: false,
            message: 'Child has already returned to Gurukul',
            valid: true,
            usedAt: request.qrPass.childReturnTime
          });
        }

        const expectedDropAt = request.qrPass.expectedDropAt || getLeaveExpectedDropAt(request);
        returnResult = await recordLeaveReturn(request, req.user.id, expectedDropAt, now);
        if (returnResult.status) {
          return res.status(returnResult.status).json({
            success: false, valid: false, message: returnResult.message, lateMinutes: returnResult.lateMinutes,
            code: returnResult.status === 410 ? 'LATE_RETURN_BLOCKED' : undefined
          });
        }
      } else {
        if (request.qrPass.entryTime) {
          return res.status(400).json({
            success: false,
            message: 'Parent has already entered for this leave request',
            valid: true,
            usedAt: request.qrPass.entryTime
          });
        }

        request.qrPass.entryTime = now;
        request.gateActors.entry = req.user.id;
        request.qrPass.usedBy = req.user.id;
        gateAction = 'gate_entered';
      }

      if (!leaveReturn) await request.save();
    }
    if (gateAction) await notifyGate(request, type, gateAction, now);

    // Prepare response
    const response = {
      success: true,
      valid: true,
      message: type === 'visit'
        ? phase === 'child_exit'
          ? 'Student exit recorded. Show the separate return pass when the student comes back.'
          : phase === 'child_return'
            ? 'Student return recorded successfully.'
            : (action === 'entry' ? 'Entry recorded successfully' : 'Exit recorded successfully')
        : phase === 'child_exit'
          ? 'Child exit recorded. Student is now on leave.'
          : phase === 'child_return'
            ? returnResult.redAlert
              ? `Red alert: Student returned ${returnResult.lateMinutes} min late with office authorization.`
              : returnResult.lateMinutes
                ? `Student return recorded ${returnResult.lateMinutes} min late.`
                : 'Student return recorded.'
            : 'Parent entry recorded. Approve child exit from the gate panel when ready.',
      request: {
        requestId: request.requestId,
        type,
        phase,
        gateStatus: type === 'leave' ? getLeaveGateStatus(request) : getVisitGateStatus(request),
        status: request.status,
        redAlert: returnResult?.redAlert,
        student: request.student ? {
          name: request.student.fullName,
          admissionNo: request.student.admissionNo
        } : null,
        parent: requestParentContact(request)
      }
    };

    if (type === 'visit') {
      response.request.visitDetails = {
        visitType: request.visitType,
        approvedDate: request.approvedDate || request.preferredDate,
        approvedStartTime: request.approvedStartTime || request.preferredStartTime,
        approvedEndTime: request.approvedEndTime || request.preferredEndTime,
        approvedVenue: request.approvedVenue,
        entryTime: request.qrPass.entryTime,
        exitTime: request.qrPass.exitTime,
        wantsShortOuting: request.wantsShortOuting,
        childExitApprovedAt: request.qrPass.childExitApprovedAt,
        expectedDropAt: request.qrPass.expectedDropAt,
        childOutTime: request.qrPass.childOutTime,
        childReturnTime: request.qrPass.childReturnTime,
        childReturnLateByMinutes: request.qrPass.childReturnLateByMinutes || 0,
        gateWindow: getVisitGateWindow(request),
        personToMeet: request.personToMeet ? {
          name: request.personToMeet.fullName,
          role: request.personToMeet.role
        } : null
      };
    } else if (type === 'leave') {
      response.request.leaveDetails = {
        leaveType: request.leaveType,
        startDate: request.startDate,
        endDate: request.endDate,
        reason: request.reason,
        entryTime: request.qrPass.entryTime,
        childExitApprovedAt: request.qrPass.childExitApprovedAt,
        expectedDropAt: request.qrPass.expectedDropAt,
        childOutTime: request.qrPass.childOutTime,
        childReturnTime: request.qrPass.childReturnTime,
        childReturnLateByMinutes: request.qrPass.childReturnLateByMinutes || 0,
        exitTime: request.qrPass.exitTime
      };
    }

    res.json(response);

  } catch (error) {
    if (error.name === 'DocumentNotFoundError') {
      return res.status(409).json({ success: false, message: 'The gate record changed. Scan again to check the current status.' });
    }
    console.error('Error verifying QR code:', error);
    res.status(500).json({
      success: false,
      message: 'Error verifying QR code',
      error: error.message
    });
  }
});

// @route   GET /api/requests/verify-qr/:requestId
// @desc    Get QR pass details by request ID (for manual entry)
// @access  Private (Admin, Principal, Coordinator, Security, Caretaker)
router.get('/verify-qr/:requestId', auth, permit(...GATE_ROLES), async (req, res) => {
  try {
    const { requestId } = req.params;
    const { type } = req.query; // 'leave' or 'visit'

    let request = null;
    if (type === 'leave') {
      request = await LeaveRequest.findOne({ requestId })
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName email phone');
    } else if (type === 'visit') {
      request = await VisitRequest.findOne({ requestId })
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName email phone')
        .populate('personToMeet', 'fullName role');
    } else {
      // Try both
      request = await LeaveRequest.findOne({ requestId })
        .populate('student', 'fullName admissionNo')
        .populate('requestedBy', 'fullName email phone');
      
      if (!request) {
        request = await VisitRequest.findOne({ requestId })
          .populate('student', 'fullName admissionNo')
          .populate('requestedBy', 'fullName email phone')
          .populate('personToMeet', 'fullName role');
      }
    }

    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Request not found'
      });
    }

    if (request.status !== 'approved') {
      return res.status(400).json({
        success: false,
        message: 'Request is not approved',
        status: request.status
      });
    }

    if (!request.qrPass || !request.qrPass.qrCode) {
      return res.status(400).json({
        success: false,
        message: 'QR pass not generated for this request'
      });
    }

    const requestType = request.constructor.modelName === 'LeaveRequest' ? 'leave' : 'visit';

    res.json({
      success: true,
      request: {
        requestId: request.requestId,
        type: requestType,
        student: request.student ? {
          name: request.student.fullName,
          admissionNo: request.student.admissionNo
        } : null,
        parent: requestParentContact(request),
        qrPass: requestType === 'leave' ? getLeaveQrPassResponse(request.qrPass) : getVisitQrPassResponse(request)
      },
      details: requestType === 'visit' ? {
        visitType: request.visitType,
        approvedDate: request.approvedDate || request.preferredDate,
        approvedStartTime: request.approvedStartTime || request.preferredStartTime,
        approvedEndTime: request.approvedEndTime || request.preferredEndTime,
        approvedVenue: request.approvedVenue
      } : {
        leaveType: request.leaveType,
        startDate: request.startDate,
        endDate: request.endDate,
        reason: request.reason
      }
    });

  } catch (error) {
    console.error('Error fetching QR pass details:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching QR pass details',
      error: error.message
    });
  }
});

export default router;
