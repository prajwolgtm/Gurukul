import mongoose from 'mongoose';

const subscription = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  endpoint: { type: String, required: true, unique: true },
  keys: {
    p256dh: { type: String, required: true },
    auth: { type: String, required: true }
  },
  validUntil: { type: Date, required: true },
  language: { type: String, enum: ['en', 'hi', 'kn'], default: 'en' },
  lastTestAt: Date
}, { timestamps: true });

subscription.index({ validUntil: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('PushSubscription', subscription);
