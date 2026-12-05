const express = require('express');
const router  = express.Router();
const NotificationLog = require('../models/NotificationLog');
const { sendWhatsAppMessage, applySendSuccessToLog } = require('../services/whatsappService');

// @route   GET /api/logs
// @desc    Fetch paginated wish/delivery history logs
router.get('/', async (req, res) => {
  try {
    const { status, channel, page = 1, limit = 50 } = req.query;
    const filter = {};
    if (status  && status  !== 'All') filter.status  = status;
    if (channel && channel !== 'All') filter.channel = channel;

    const [logs, total] = await Promise.all([
      NotificationLog.find(filter)
        .sort({ timestamp: -1 })
        .skip((page - 1) * limit)
        .limit(Number(limit))
        .lean(),
      NotificationLog.countDocuments(filter),
    ]);

    res.json({ success: true, logs, total, page: Number(page), limit: Number(limit) });
  } catch (err) {
    console.error('[Logs GET Error]:', err);
    res.status(500).json({ success: false, message: 'Failed to retrieve history logs.' });
  }
});

// @route   DELETE /api/logs
// @desc    Clear all logs (admin utility)
router.delete('/', async (req, res) => {
  try {
    await NotificationLog.deleteMany({});
    res.json({ success: true, message: 'All logs cleared successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to clear logs.' });
  }
});

// @route   POST /api/logs/:id/retry
// @desc    Retry a failed or pending alert
router.post('/:id/retry', async (req, res) => {
  try {
    const log = await NotificationLog.findById(req.params.id);
    if (!log) return res.status(404).json({ success: false, message: 'Log entry not found.' });

    if (['Sent', 'Delivered', 'Read'].includes(log.status)) {
      return res.status(400).json({ success: false, message: `This message is already ${log.status}. Cannot retry.` });
    }

    log.status         = 'Pending';
    log.deliveryStatus = 'pending';
    log.errorCode      = '';
    log.errorDetails   = '';
    await log.save();

    try {
      const apiResponse = await sendWhatsAppMessage(log.phoneNumber, log.message, {
        logId: log._id.toString(),
      });
      log.timestamp = new Date();
      await applySendSuccessToLog(log, apiResponse);
    } catch (sendErr) {
      log.status         = 'Failed';
      log.deliveryStatus = 'failed';
      log.errorDetails   = sendErr.message;
      log.timestamp      = new Date();
      await log.save();
    }

    res.json({
      success: log.status !== 'Failed',
      status: log.status,
      deliveryStatus: log.deliveryStatus,
      message: log.status !== 'Failed'
        ? `Retry successful! Message dispatched via ${log.channel} (${log.status}).`
        : `Retry failed: ${log.errorDetails}`,
    });
  } catch (err) {
    console.error('[Retry Error]:', err);
    res.status(500).json({ success: false, message: 'Server error during retry.' });
  }
});

module.exports = router;
