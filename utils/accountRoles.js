import { ROLES } from './roles.js';

export const SUPER_ADMIN = 'Super Admin';
export const STAFF_ROLES = [
  ROLES.ADMIN, ROLES.PRINCIPAL, ROLES.COORDINATOR, ROLES.HOD,
  ROLES.TEACHER, ROLES.SECURITY, ROLES.CARETAKER, ROLES.OFFICE_STAFF
];

export function superAdminIds() {
  return (process.env.GURUKUL_SUPER_ADMIN_IDS || '').split(',')
    .map(id => id.trim().toLowerCase()).filter(id => /^[a-f0-9]{24}$/.test(id));
}

export function isSuperAdmin(user) {
  return user?.role === ROLES.ADMIN && superAdminIds().includes(String(user._id ?? user.id));
}

export function allowedRoleChanges(actor, target) {
  if (actor.role !== ROLES.ADMIN || String(actor.id) === String(target._id) ||
      isSuperAdmin(target) || !STAFF_ROLES.includes(target.role)) return [];
  const canManageAdmins = isSuperAdmin(actor);
  if (target.role === ROLES.ADMIN && !canManageAdmins) return [];
  return STAFF_ROLES.filter(role => role !== target.role && (role !== ROLES.ADMIN || canManageAdmins));
}

export function canManageCredentials(actor, target) {
  if (!target) return false;
  if (String(actor.id) === String(target._id)) return true;
  if (isSuperAdmin(target)) return false;
  return target.role !== ROLES.ADMIN || isSuperAdmin(actor);
}
