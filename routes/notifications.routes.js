import express from 'express';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import PushSubscription from '../models/PushSubscription.js';
import { officeActionAuth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { NOTIFICATION_ROLES, notificationFeed, validNoticeId } from '../utils/notificationAccess.js';
import { isPushEndpoint, pushSettings, sendTestPush } from '../utils/pushDelivery.js';

const router = express.Router();
router.use(officeActionAuth, permit(...NOTIFICATION_ROLES));

const safeRoute = handler => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    await handler(req, res);
  } catch {
    res.status(500).json({ success: false, message: 'Unable to complete the notification action.' });
  }
};

router.get('/', safeRoute(async (req, res) => {
  const query = { recipient: req.user.id, expiresAt: { $gt: new Date() } };
  const records = await Notification.find(query).sort({ createdAt: -1, _id: -1 }).limit(100).lean();
  const open = req.query.open;
  if (validNoticeId(open) && !records.some(item => String(item._id) === open)) {
    const older = await Notification.findOne({ ...query, _id: open }).lean();
    if (older) records.push(older);
  }
  const account = await User.findById(req.user.id).select('role email isActive accountStatus').lean();
  const items = account ? await notificationFeed(records, { ...account, id: req.user.id }) : [];
  res.json({ success: true, items, unreadCount: items.filter(item => !item.readAt).length });
}));

router.get('/settings', safeRoute(async (req, res) => {
  res.json({ success: true, publicKey: pushSettings()?.publicKey || null });
}));

router.patch('/read', safeRoute(async (req, res) => {
  const { id, all } = req.body || {};
  if (all !== true && !validNoticeId(id)) return res.status(400).json({ success: false, message: 'Choose a valid notification.' });
  await Notification.updateMany({ recipient: req.user.id, readAt: null, ...(all === true ? {} : { _id: id }) },
    { $set: { readAt: new Date() }, $unset: { nextPushAt: 1 } });
  res.json({ success: true });
}));

function validKey(str, length) {
  return typeof str === 'string' && str.length <= 90 && /^[A-Za-z0-9_-]+={0,2}$/.test(str)
    && Buffer.from(str, 'base64url').length === length;
}

router.put('/subscription', safeRoute(async (req, res) => {
  const { endpoint, keys, language } = req.body || {};
  if (!pushSettings()) return res.status(503).json({ success: false, message: 'Push notifications are not configured.' });
  if (!isPushEndpoint(endpoint) || !validKey(keys?.p256dh, 65) || !validKey(keys?.auth, 16)) {
    return res.status(400).json({ success: false, message: 'This browser’s push subscription is unsupported or invalid.' });
  }
  const validUntil = new Date(Math.min(
    Date.now() + 30 * 24 * 60 * 60 * 1000,
    req.user.exp ? req.user.exp * 1000 : Infinity
  ));
  try {
    await PushSubscription.updateOne({
      endpoint, 'keys.p256dh': keys.p256dh, 'keys.auth': keys.auth
    }, { $set: { user: req.user.id, validUntil, ...(['en', 'hi', 'kn'].includes(language) && { language }) } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    return res.status(409).json({ success: false, message: 'This subscription changed. Re-enable push on this device.' });
  }
  res.json({ success: true });
}));

router.delete('/subscription', safeRoute(async (req, res) => {
  if (!isPushEndpoint(req.body?.endpoint)) return res.status(400).json({ success: false, message: 'Invalid push subscription.' });
  await PushSubscription.deleteOne({ user: req.user.id, endpoint: req.body.endpoint });
  res.json({ success: true });
}));

router.post('/test', safeRoute(async (req, res) => {
  const settings = pushSettings();
  if (!settings) return res.status(503).json({ success: false, message: 'Push notifications are not configured.' });
  const endpoint = req.body?.endpoint;
  if (!isPushEndpoint(endpoint)) return res.status(400).json({ success: false, message: 'Invalid push subscription.' });
  const now = new Date();
  const filter = { user: req.user.id, endpoint, validUntil: { $gt: now } };
  const device = await PushSubscription.findOneAndUpdate({
    ...filter, $or: [{ lastTestAt: null }, { lastTestAt: { $lte: new Date(now - 60_000) } }]
  }, { $set: { lastTestAt: now } }, { new: true }).lean();
  if (!device) {
    if (await PushSubscription.exists(filter)) {
      return res.status(429).json({ success: false, message: 'Wait one minute before sending another test.' });
    }
    return res.status(404).json({ success: false, message: 'Enable push on this device before sending a test.' });
  }
  try {
    await sendTestPush(device, settings);
  } catch (error) {
    if ([404, 410].includes(error.statusCode)) {
      return res.status(410).json({ success: false, message: 'This device subscription expired. Disable push and enable it again.' });
    }
    return res.status(502).json({ success: false, message: 'The push provider could not accept the test. Try again in a minute.' });
  }
  res.json({ success: true });
}));

export default router;
