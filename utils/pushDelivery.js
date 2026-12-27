import webPush from 'web-push';
import Notification from '../models/Notification.js';
import PushSubscription from '../models/PushSubscription.js';
import User from '../models/User.js';
import { authorizedPushDetails } from './notificationAccess.js';
import { formatPushPreview, pushText } from './pushLanguage.js';

const allowedHosts = [
  'fcm.googleapis.com', 'updates.push.services.mozilla.com',
  'push.apple.com', 'notify.windows.com', 'push.opera.com'
];

export function isPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      allowedHosts.some(host => url.hostname === host ||
        (host !== 'fcm.googleapis.com' && url.hostname.endsWith('.' + host)));
  } catch { return false; }
}

export function pushSettings() {
  const { WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey, WEB_PUSH_CONTACT: subject } = process.env;
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

async function sendPush(device, payload, settings, ttl) {
  return webPush.sendNotification({ endpoint: device.endpoint, keys: device.keys },
    JSON.stringify(payload), { vapidDetails: settings, timeout: 5000, TTL: ttl, urgency: 'normal' });
}

export const sendTestPush = (device, settings) => sendPush(device, {
  test: true,
  ...(['hi', 'kn'].includes(device.language) && {
    title: pushText(device.language, 'Sri Sri Gurukul'),
    body: pushText(device.language, 'This is a test notification from Gurukul.')
  })
}, settings, 60);

async function sendToDevice(device, details, settings) {
  if (!isPushEndpoint(device.endpoint)) return;
  try {
    await sendPush(device, formatPushPreview(details, device.language), settings, 900);
  } catch (error) {
    if ([404, 410].includes(error.statusCode)) {
      await PushSubscription.deleteOne({ _id: device._id, updatedAt: device.updatedAt });
    } else if (error.statusCode !== 400 && error.statusCode !== 413) {
      // Do not log the subscription endpoint or the provider's response body.
      throw new Error('Push provider unavailable');
    }
  }
}

async function sendNotice(notice, settings) {
  const owner = await User.findById(notice.recipient).select('role email isActive accountStatus').lean();
  if (!owner) return;
  const details = await authorizedPushDetails(notice, owner);
  if (!details) return;
  const devices = await PushSubscription.find({ user: notice.recipient, validUntil: { $gt: new Date() } }).lean();
  const results = await Promise.allSettled(devices.map(device => sendToDevice(device, details, settings)));
  if (results.some(result => result.status === 'rejected')) throw new Error('Push delivery incomplete');
}

export function startPushWorker() {
  const settings = pushSettings();
  if (!settings) return;
  let running = false;
  const minimumDate = () => new Date(Date.now() - 24 * 60 * 60 * 1000);
  const drain = async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 25; i++) {
        const now = new Date();
        const lease = new Date(Date.now() + 60000);
        const notice = await Notification.findOneAndUpdate(
          { nextPushAt: { $lte: now }, createdAt: { $gte: minimumDate() }, pushAttempts: { $lt: 4 }, readAt: null },
          { $set: { nextPushAt: lease }, $inc: { pushAttempts: 1 } },
          { new: true, sort: { nextPushAt: 1 } }
        ).lean();
        if (!notice) break;
        const claim = { _id: notice._id, nextPushAt: lease };
        try {
          await sendNotice(notice, settings);
          await Notification.updateOne(claim, { $unset: { nextPushAt: 1 } });
        } catch {
          if (notice.pushAttempts >= 4) {
            await Notification.updateOne(claim, { $unset: { nextPushAt: 1 } });
          } else {
            await Notification.updateOne(claim, { $set: { nextPushAt: new Date(Date.now() + 60000 * 2 ** notice.pushAttempts) } });
          }
        }
      }
    } catch {
      console.error('Gurukul notification worker could not check for pending alerts.');
    } finally { running = false; }
  };
  drain();
  const timer = setInterval(drain, 10000);
  timer.unref();
}
