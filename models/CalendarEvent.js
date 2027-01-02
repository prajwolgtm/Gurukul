import mongoose from 'mongoose';

const calendarEventSchema = new mongoose.Schema({
  date: { type: String, required: true },
  kind: { type: String, enum: ['tithi', 'nakshatra', 'holiday', 'event'], required: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  details: { type: String, trim: true, maxlength: 1000, default: '' },
  noClasses: { type: Boolean, default: false },
  originalDate: String,
  paksha: { type: String, enum: ['Shukla', 'Krishna'] },
  deleted: { type: Boolean, default: false },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

calendarEventSchema.index({ date: 1 });
calendarEventSchema.index({ originalDate: 1 }, { unique: true, sparse: true });

export default mongoose.model('CalendarEvent', calendarEventSchema);
