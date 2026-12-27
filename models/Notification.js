import mongoose from 'mongoose';

const notification = new mongoose.Schema({
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  subjectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student' },
  kind: { type: String, enum: ['leave', 'visit', 'note'], required: true },
  action: { type: String, enum: [
    'submitted', 'approved', 'rejected', 'rescheduled', 'cancelled', 'added', 'updated',
    'gate_entered', 'gate_exited', 'gate_exited_together', 'gate_returned',
    'gate_returned_late', 'gate_returned_overdue', 'gate_return_blocked'
  ], required: true },
  eventKey: { type: String, required: true },
  readAt: { type: Date, default: null },
  nextPushAt: Date,
  pushAttempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true }
}, { timestamps: true });

notification.index({ recipient: 1, eventKey: 1 }, { unique: true });
notification.index({ recipient: 1, createdAt: -1 });
notification.index({ nextPushAt: 1 }, { sparse: true });
notification.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('Notification', notification);
