import jwt from 'jsonwebtoken';

import mongoose from 'mongoose';
import User from '../models/User.js';
import { isSuperAdmin } from '../utils/accountRoles.js';

const authenticate = allowOfficeAction => async (req, res, next) => {
  const header = req.headers.authorization;
  
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ 
      success: false,
      message: 'Access denied. No token provided.' 
    });
  }
  
  const token = header.split(' ')[1];
  
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (!mongoose.isObjectIdOrHexString(payload.id)) {
      return res.status(401).json({ success: false, message: 'Invalid session.' });
    }
    const account = await User.findById(payload.id).select('role isActive roleChangedAt').lean();
    if (!account || account.isActive === false || account.role !== payload.role ||
      (account.roleChangedAt && account.roleChangedAt.getTime() !== payload.roleRevision)) {
      return res.status(401).json({ success: false, message: 'Account access changed. Please sign in again.' });
    }
    req.user = { ...payload, isSuperAdmin: isSuperAdmin(account) };
    if (!allowOfficeAction && account.role === 'Office Staff' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return res.status(403).json({
        success: false,
        message: 'Office Staff accounts have read-only access.'
      });
    }
    next();
  } catch (error) {
    return res.status(401).json({ 
      success: false,
      message: 'Invalid token.' 
    });
  }
};

export const auth = authenticate(false);
export const officeActionAuth = authenticate(true);

// Optional auth - doesn't fail if no token
export const optionalAuth = (req, res, next) => {
  const header = req.headers.authorization;
  
  if (!header?.startsWith('Bearer ')) {
    return next();
  }
  
  const token = header.split(' ')[1];
  
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = payload;
  } catch (error) {
    // Ignore invalid tokens in optional auth
  }
  
  next();
};
