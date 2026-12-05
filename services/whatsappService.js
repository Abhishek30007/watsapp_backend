const twilio = require('twilio');
const axios = require('axios');
const NotificationLog = require('../models/NotificationLog');
const Wish = require('../models/Wish');
const AdminAlert = require('../models/AdminAlert');

const DELIVERY_STATUS_RANK = {
  pending: 0,
  queued: 1,
  accepted: 1,
  sending: 2,
  sent: 3,
  delivered: 4,
  read: 5,
  failed: 6,
  undelivered: 6,
  canceled: 6,
};

/**
 * Resolves the public Twilio status callback URL from environment variables.
 * Optionally appends ?logId=<id> to avoid webhook-before-save race conditions.
 * @param {string} [logId]
 * @returns {string|null}
 */
function getStatusCallbackUrl(logId = '') {
  let base = null;
  if (process.env.TWILIO_STATUS_CALLBACK_URL) {
    base = process.env.TWILIO_STATUS_CALLBACK_URL.trim();
  } else if (process.env.PUBLIC_BASE_URL) {
    base = `${process.env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '')}/api/whatsapp/status-callback`;
  }
  if (!base) return null;
  if (!logId) return base;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}logId=${encodeURIComponent(String(logId))}`;
}

function isTimeoutError(err) {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    err.code === 'ECONNABORTED' ||
    err.code === 'ETIMEDOUT' ||
    err.isTimeout === true ||
    msg.includes('timeout') ||
    msg.includes('timed out')
  );
}

function withTimeout(promise, timeoutMs, label = 'External API request') {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      err.isTimeout = true;
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Maps a raw Twilio delivery status string to NotificationLog.status.
 * @param {string} deliveryStatus
 * @param {boolean} hasStatusCallback
 * @returns {'Pending'|'Sent'|'Delivered'|'Read'|'Failed'}
 */
function mapTwilioStatusToLogStatus(deliveryStatus, hasStatusCallback = Boolean(getStatusCallbackUrl())) {
  const normalized = String(deliveryStatus || '').trim().toLowerCase();
  if (['failed', 'undelivered', 'canceled'].includes(normalized)) return 'Failed';
  if (normalized === 'read') return 'Read';
  if (normalized === 'delivered') return 'Delivered';
  if (normalized === 'sent') return 'Sent';
  // When queued/accepted/sending: wait in Pending if webhook callbacks are active, else preserve Sent
  return hasStatusCallback ? 'Pending' : 'Sent';
}

/**
 * Sends a WhatsApp message via Twilio Programmable Messaging API.
 * @param {string} toPhoneNumber - Recipient's phone number in E.164 (e.g. +919876543210).
 * @param {string} messageText - The body content of the message.
 * @param {object} [options] - Optional overrides (e.g. statusCallback).
 * @returns {Promise<object>} The Twilio message response object.
 */
async function sendTwilioWhatsAppMessage(toPhoneNumber, messageText, options = {}) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  // Twilio WhatsApp sender format is usually "whatsapp:+14155238886" (sandbox) or customized sender
  const fromNumber = process.env.TWILIO_WHATSAPP_NUMBER || process.env.TWILIO_PHONE_NUMBER;

  if (!accountSid || !authToken || !fromNumber) {
    throw new Error('Twilio WhatsApp credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_NUMBER or TWILIO_PHONE_NUMBER) are not configured.');
  }

  const client = twilio(accountSid, authToken);

  const cleanFrom = fromNumber.startsWith('whatsapp:') ? fromNumber : `whatsapp:${fromNumber}`;
  const cleanTo = toPhoneNumber.startsWith('whatsapp:') ? toPhoneNumber : `whatsapp:${toPhoneNumber}`;
  const statusCallback = options.statusCallback || getStatusCallbackUrl(options.logId || '');
  const timeoutMs = options.timeoutMs || 15000;

  const createPayload = {
    from: cleanFrom,
    to: cleanTo,
    body: messageText,
  };
  if (statusCallback) {
    createPayload.statusCallback = statusCallback;
  }

  console.log(`[Twilio WhatsApp] Dispatching message from ${cleanFrom} to ${cleanTo}...`);
  const message = await withTimeout(
    client.messages.create(createPayload),
    timeoutMs,
    'Twilio WhatsApp API'
  );

  console.log(`[Twilio WhatsApp] Sent successfully! SID: ${message.sid}, Status: ${message.status}`);
  return {
    provider: 'twilio',
    sid: message.sid,
    status: message.status,
    to: message.to,
    from: message.from,
    dateCreated: message.dateCreated,
    hasStatusCallback: Boolean(statusCallback),
  };
}

/**
 * Sends a WhatsApp message using the Wappfly API (Alternative/Fallback gateway).
 * @param {string} toPhoneNumber - Recipient's phone number (e.g., +919876543210).
 * @param {string} messageText - The body content of the message.
 * @returns {Promise<object>} The API response data.
 */
async function sendWappflyWhatsAppMessage(toPhoneNumber, messageText) {
  const apiToken = process.env.WAPPFLY_API_TOKEN;
  if (!apiToken) {
    throw new Error('Wappfly API token is not configured. Please set WAPPFLY_API_TOKEN in your environment.');
  }

  const cleanNumber = toPhoneNumber.replace(/\D/g, '');
  const formattedPhoneNumber = `${cleanNumber}@s.whatsapp.net`;

  const url = 'https://wappfly.com/api/messages/send';
  const headers = {
    'X-API-Token': apiToken,
    'Content-Type': 'application/json',
  };
  const data = {
    to: formattedPhoneNumber,
    text: messageText,
  };

  const response = await axios.post(url, data, { headers, timeout: 15000 });
  return {
    provider: 'wappfly',
    ...(typeof response.data === 'object' && response.data !== null ? response.data : { raw: response.data }),
  };
}

/**
 * Unified WhatsApp dispatcher. Prioritizes Twilio if configured, otherwise falls back to Wappfly.
 * @param {string} toPhoneNumber - Recipient's phone number.
 * @param {string} messageText - The body content of the message.
 * @param {object} [options] - Optional overrides forwarded to Twilio.
 * @returns {Promise<object>}
 */
async function sendWhatsAppMessage(toPhoneNumber, messageText, options = {}) {
  if (!toPhoneNumber || typeof toPhoneNumber !== 'string') {
    throw new Error('Recipient phone number must be a non-empty string.');
  }
  if (!messageText || typeof messageText !== 'string') {
    throw new Error('Message text must be a non-empty string.');
  }

  // If Twilio credentials are provided, use Twilio
  // if twillo is down then send to wappfly
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    try {
      return await sendTwilioWhatsAppMessage(toPhoneNumber, messageText, options);
    } catch (twilioErr) {
      console.warn('[WhatsApp Service] Twilio dispatch failed, trying Wappfly fallback if configured...', twilioErr.message);
      if (process.env.WAPPFLY_API_TOKEN) {
        return await sendWappflyWhatsAppMessage(toPhoneNumber, messageText);
      }
      throw twilioErr;
    }
  }

  // Otherwise, use Wappfly
  return await sendWappflyWhatsAppMessage(toPhoneNumber, messageText);
}

/**
 * Updates and saves a NotificationLog document with the provider API response.
 * @param {import('mongoose').Document} log
 * @param {object} apiResponse
 * @param {object} [extraMetadata]
 */
async function applySendSuccessToLog(log, apiResponse, extraMetadata = null) {
  if (apiResponse?.sid) {
    const rawStatus = String(apiResponse.status || 'queued').trim().toLowerCase();
    log.twilioSid = apiResponse.sid;
    log.deliveryStatus = rawStatus;
    log.status = mapTwilioStatusToLogStatus(rawStatus, apiResponse.hasStatusCallback);
  } else {
    log.deliveryStatus = 'sent';
    log.status = 'Sent';
  }
  if (extraMetadata) {
    log.metadata = { ...(log.metadata || {}), ...extraMetadata };
  }
  await log.save();
  return log;
}

/**
 * Idempotently applies a Twilio StatusCallback event (2 -> 1) to NotificationLog and linked records.
 * @param {object} params
 * @param {string} params.messageSid
 * @param {string} params.messageStatus
 * @param {string} [params.errorCode]
 * @param {string} [params.errorMessage]
 * @returns {Promise<object>}
 */
async function applyTwilioWebhookUpdate({ messageSid, messageStatus, errorCode = '', errorMessage = '', logId = '' }) {
  const sid = String(messageSid || '').trim();
  const normalizedStatus = String(messageStatus || '').trim().toLowerCase();

  if (!sid || !normalizedStatus) {
    return { matched: false, updated: false, reason: 'missing_sid_or_status' };
  }

  let log = await NotificationLog.findOne({ twilioSid: sid });
  if (!log && logId) {
    try {
      log = await NotificationLog.findById(String(logId).trim());
      if (log && !log.twilioSid) {
        log.twilioSid = sid;
      }
    } catch (lookupErr) {
      // Ignore invalid ObjectId format
    }
  }
  if (!log) {
    return { matched: false, updated: false, reason: 'log_not_found' };
  }

  const currentStatus = String(log.deliveryStatus || 'pending').trim().toLowerCase();
  const currentRank = DELIVERY_STATUS_RANK[currentStatus] ?? 0;
  const incomingRank = DELIVERY_STATUS_RANK[normalizedStatus];

  if (incomingRank === undefined) {
    return { matched: true, updated: false, reason: 'unknown_status', log };
  }

  // Ignore duplicate retries or out-of-order stale callbacks (e.g., "sent" arriving after "delivered")
  if (incomingRank < currentRank || (incomingRank === currentRank && currentStatus === normalizedStatus)) {
    return { matched: true, updated: false, reason: 'duplicate_or_stale', log };
  }

  log.deliveryStatus = normalizedStatus;
  log.status = mapTwilioStatusToLogStatus(normalizedStatus, true);
  log.lastWebhookAt = new Date();

  const isFailure = ['failed', 'undelivered', 'canceled'].includes(normalizedStatus);
  if (isFailure) {
    if (errorCode) {
      log.errorCode = String(errorCode);
    }
    const detailParts = [];
    if (errorCode) detailParts.push(`Twilio Error ${errorCode}`);
    detailParts.push(errorMessage || `WhatsApp delivery ${normalizedStatus}`);
    log.errorDetails = detailParts.join(': ');
  }

  await log.save();

  if (isFailure) {
    if (log.wishId) {
      await Wish.findByIdAndUpdate(log.wishId, { status: 'FAILED' });
    }
    if (log.adminAlertId) {
      await AdminAlert.findByIdAndUpdate(log.adminAlertId, { status: 'FAILED' });
    }
  }

  return { matched: true, updated: true, log };
}

/**
 * Pull-reconciliation helper: queries Twilio REST API for recent non-terminal logs
 * in case a statusCallback webhook (2 -> 1) was missed during downtime.
 * @param {object} [options]
 * @param {number} [options.limit=50]
 * @returns {Promise<{checked: number, updated: number, errors: number}>}
 */
async function syncPendingTwilioStatuses({ limit = 50 } = {}) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (!accountSid || !authToken) {
    throw new Error('Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN) are not configured.');
  }

  const client = twilio(accountSid, authToken);
  const pendingLogs = await NotificationLog.find({
    twilioSid: { $ne: '' },
    status: { $in: ['Pending', 'Sent'] },
  })
    .sort({ timestamp: -1 })
    .limit(limit);

  let updated = 0;
  let errors = 0;

  for (const log of pendingLogs) {
    try {
      const msg = await client.messages(log.twilioSid).fetch();
      const result = await applyTwilioWebhookUpdate({
        messageSid: msg.sid,
        messageStatus: msg.status,
        errorCode: msg.errorCode ? String(msg.errorCode) : '',
        errorMessage: msg.errorMessage || '',
      });
      if (result.updated) updated += 1;
    } catch (err) {
      errors += 1;
      console.warn(`[Twilio Sync] Failed to fetch status for SID ${log.twilioSid}:`, err.message);
    }
  }

  return { checked: pendingLogs.length, updated, errors };
}

module.exports = {
  DELIVERY_STATUS_RANK,
  getStatusCallbackUrl,
  isTimeoutError,
  mapTwilioStatusToLogStatus,
  sendWhatsAppMessage,
  sendTwilioWhatsAppMessage,
  sendWappflyWhatsAppMessage,
  applySendSuccessToLog,
  applyTwilioWebhookUpdate,
  syncPendingTwilioStatuses,
};
