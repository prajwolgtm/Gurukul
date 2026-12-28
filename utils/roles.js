export const ROLES = {
  ADMIN: 'Admin',
  COORDINATOR: 'Coordinator', // Hostel Coordinator - same access as Admin
  PRINCIPAL: 'Principal',
  HOD: 'HOD',
  TEACHER: 'Teacher',
  PARENT: 'Parent',
  SECURITY: 'Security',
  OFFICE_STAFF: 'Office Staff',
  CARETAKER: 'Caretaker', // Legacy role - kept for backward compatibility
  STUDENT: 'Student'
};

export const ACCESS_LEVELS = {
  [ROLES.ADMIN]: 10,
  [ROLES.COORDINATOR]: 10, // Same level as Admin - can do everything
  [ROLES.PRINCIPAL]: 10,
  [ROLES.HOD]: 7,
  [ROLES.TEACHER]: 5,
  [ROLES.SECURITY]: 4,
  [ROLES.OFFICE_STAFF]: 3,
  [ROLES.CARETAKER]: 4, // Legacy Hostel Coordinator role
  [ROLES.PARENT]: 2,
  [ROLES.STUDENT]: 1
};

export const TASK_ASSIGNERS = new Set([ROLES.PRINCIPAL, ROLES.HOD]);
export const TASK_ASSIGNEES = new Set([ROLES.TEACHER]);

// Attendance Management Permissions
export const ATTENDANCE_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR, // Coordinator can manage all attendance
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.CARETAKER // Legacy Hostel Coordinator
]);

export const ATTENDANCE_VIEWERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.TEACHER,
  ROLES.SECURITY,
  ROLES.CARETAKER,
  ROLES.PARENT, // Parents can view their child's attendance
  ROLES.OFFICE_STAFF
]);

export const BULK_ATTENDANCE_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR, // Coordinator - main role for daily attendance
  ROLES.PRINCIPAL,
  ROLES.CARETAKER // Legacy Hostel Coordinator
]);

// Hostel Management Permissions
export const HOSTEL_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR, // Coordinator manages hostel
  ROLES.PRINCIPAL,
  ROLES.CARETAKER
]);

export const DISCIPLINARY_REPORTERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.TEACHER,
  ROLES.SECURITY,
  ROLES.CARETAKER
]);

// Account Management Permissions
export const ACCOUNT_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL
]);

export const TEACHER_VERIFIERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL
]);

// Full System Access (All permissions)
export const FULL_ACCESS_ROLES = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL
]);

// Exam Management Permissions
export const EXAM_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD
]);

export const EXAM_VIEWERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.TEACHER,
  ROLES.PARENT, // Parents can view their child's exam results
  ROLES.OFFICE_STAFF
]);

// Class Management Permissions
export const CLASS_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.HOD,
  ROLES.TEACHER // Teachers can manage their assigned classes
]);

// Student Management Permissions
export const STUDENT_MANAGERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL
]);

export const STUDENT_WALLET_ROLES = [
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL,
  ROLES.OFFICE_STAFF
];

export const STUDENT_DATA_VIEWERS = new Set([
  ROLES.ADMIN,
  ROLES.COORDINATOR,
  ROLES.PRINCIPAL, 
  ROLES.HOD, 
  ROLES.TEACHER,
  ROLES.OFFICE_STAFF
]); 
