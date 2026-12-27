import LeaveRequest from '../models/LeaveRequest.js';
import { notifyGate } from './notifications.js';

export const returnGraceMs = 30 * 60 * 1000;
export const returnBlockedMessage = 'Return QR expired. Student is already more than 30 minutes late. Please contact Veda Office to authorize entry.';

export const leaveReturnFilter = request => ({
  _id: request._id,
  status: 'approved',
  'qrPass.childOutTime': { $type: 'date' },
  'qrPass.childReturnTime': null,
  'qrPass.childReturnPass.passToken': request.qrPass.childReturnPass.passToken
});

export async function recordLeaveReturn(request, actor, expectedDropAt, now) {
  const pass = request.qrPass;
  const delay = expectedDropAt ? now.getTime() - expectedDropAt.getTime() : 0;
  const lateMinutes = Math.max(0, Math.ceil(delay / 60000));
  const filter = leaveReturnFilter(request);
  if (delay > returnGraceMs && (!pass.returnOverrideAt || !pass.childReturnPass.validUntil ||
    now > pass.childReturnPass.validUntil)) {
    const blocked = await LeaveRequest.updateOne({ ...filter, 'qrPass.blockedReturnAt': null }, {
      $set: { 'qrPass.blockedReturnAt': now, 'qrPass.blockedReturnBy': actor }
    });
    if (blocked.modifiedCount) await notifyGate(request, 'leave', 'gate_return_blocked', now);
    return { status: 410, message: returnBlockedMessage, lateMinutes };
  }

  const saved = await LeaveRequest.updateOne(filter, {
    $set: {
      'qrPass.childReturnTime': now,
      'qrPass.childReturnLateByMinutes': lateMinutes,
      'qrPass.lateReturnNotedAt': lateMinutes ? now : null,
      'gateActors.childReturn': actor,
      'qrPass.childReturnPass.usedAt': now,
      'qrPass.childReturnPass.usedBy': actor
    }
  });
  if (!saved.modifiedCount) return { status: 409, message: 'This return pass has changed or the student has already returned.' };
  pass.childReturnTime = now;
  pass.childReturnLateByMinutes = lateMinutes;
  const action = pass.blockedReturnAt ? 'gate_returned_overdue' : lateMinutes ? 'gate_returned_late' : 'gate_returned';
  await notifyGate(request, 'leave', action, now);
  return { lateMinutes, redAlert: Boolean(pass.blockedReturnAt) };
}
