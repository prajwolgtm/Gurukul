import QRCode from 'qrcode';
import crypto from 'crypto';
import { buildIndiaDateTime } from './indiaTime.js';

/**
 * Generate QR code pass for leave/visit requests
 * @param {Object} requestData - Request data (LeaveRequest or VisitRequest)
 * @param {String} requestType - 'leave' or 'visit'
 * @returns {Object} QR code data and image
 */
export async function generateQRPass(requestData, requestType, options = {}) {
  try {
    // Generate unique pass token
    const passToken = crypto.randomBytes(32).toString('hex');
    
    // Calculate validity period
    const now = new Date();
    let validUntil;
    
    if (options.validUntil) {
      validUntil = options.validUntil;
    } else if (requestType === 'leave') {
      // Valid until end date + 1 day buffer
      validUntil = new Date(requestData.endDate);
      validUntil.setDate(validUntil.getDate() + 1);
      validUntil.setHours(23, 59, 59, 999);
    } else if (requestType === 'visit') {
      // Valid until approved end time + 1 hour gate buffer
      const approvedDate = requestData.approvedDate || requestData.preferredDate;
      const endTime = requestData.approvedEndTime || requestData.preferredEndTime;
      const endsAt = buildIndiaDateTime(approvedDate, endTime);
      validUntil = endsAt ? new Date(endsAt.getTime() + 60 * 60 * 1000) : new Date(approvedDate);
      if (options.phase?.startsWith('child_') && requestData.qrPass?.expectedDropAt) {
        const outingValidUntil = new Date(new Date(requestData.qrPass.expectedDropAt).getTime() + 60 * 60 * 1000);
        if (outingValidUntil > validUntil) validUntil = outingValidUntil;
      }
    }
    
    // Create QR data payload
    const qrPayload = {
      requestId: requestData.requestId,
      type: requestType,
      token: passToken,
      phase: options.phase || (requestType === 'leave' ? 'parent_entry' : 'gate'),
      studentId: requestData.student?._id?.toString() || requestData.student?.toString(),
      parentId: requestData.requestedBy?._id?.toString() || requestData.requestedBy?.toString(),
      validUntil: validUntil.toISOString(),
      timestamp: now.toISOString()
    };
    
    // Encode payload as JSON string
    const qrDataString = JSON.stringify(qrPayload);
    
    // Generate QR code as base64 data URL
    const qrCodeDataURL = await QRCode.toDataURL(qrDataString, {
      errorCorrectionLevel: 'M',
      type: 'image/png',
      quality: 0.92,
      margin: 1,
      width: 300
    });
    
    return {
      qrCode: qrCodeDataURL,
      qrData: qrDataString,
      passToken,
      phase: qrPayload.phase,
      generatedAt: now,
      validUntil
    };
  } catch (error) {
    console.error('Error generating QR pass:', error);
    throw new Error('Failed to generate QR pass');
  }
}

/**
 * Verify QR code pass
 * @param {String} qrDataString - QR data string from scanned code
 * @returns {Object} Verification result
 */
export function verifyQRPass(qrDataString, { deferExpiry = false } = {}) {
  try {
    const payload = JSON.parse(qrDataString);
    const now = new Date();
    const validUntil = new Date(payload.validUntil);
    
    // Check if expired
    if (!Number.isFinite(validUntil.getTime()) || (!deferExpiry && now > validUntil)) {
      return {
        valid: false,
        error: 'QR pass has expired',
        payload: null
      };
    }
    
    return {
      valid: true,
      payload,
      error: null
    };
  } catch (error) {
    return {
      valid: false,
      error: 'Invalid QR code format',
      payload: null
    };
  }
}
