import Notification from '../models/Notification.js';
import { notificationRecipients } from './notificationAccess.js';
import { pushSettings } from './pushDelivery.js';

const retentionMs = 30 * 24 * 60 * 60 * 1000;

async function enqueue(notification, at, actorId) {
  try {
    const users = await notificationRecipients(notification, actorId);
    if (!users.length) return;
    const eventKey = [notification.kind, notification.subjectId, notification.action,
      ...(notification.action.startsWith('gate_') ? [] : [new Date(at).toISOString()])].join(':');
    const now = new Date();
    await Notification.bulkWrite(users.map(recipient => ({
      updateOne: {
        filter: { eventKey, recipient },
        update: { $setOnInsert: {
          ...notification, recipient, eventKey, readAt: null, createdAt: now, updatedAt: now,
          expiresAt: new Date(now.getTime() + retentionMs),
          ...(pushSettings() && { nextPushAt: now })
        } },
        upsert: true, timestamps: false
      }
    })), { ordered: false });
  } catch {
    console.error('Gurukul could not save a notification for a completed action.');
  }
}

export const notifyRequest = (request, kind, action, actorId) => enqueue(
  { subjectId: request._id, kind, action },
  action === 'submitted' ? request.createdAt : request.updatedAt || request.reviewDate || new Date(),
  actorId
);

export const notifyGate = (request, kind, action, at) => enqueue(
  { subjectId: request._id, kind, action }, at, null
);

export const notifyNote = (student, note, action, actorId) => enqueue(
  { subjectId: note._id, studentId: student._id, kind: 'note', action },
  note.updatedAt || note.createdAt || new Date(),
  actorId
);
