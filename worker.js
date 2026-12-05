require('dotenv').config();
const mongoose = require('mongoose');
const { Worker } = require('bullmq');
const connectDB = require('./config/db');
const { redisConnection } = require('./config/redis');
const {
  INGEST_QUEUE_NAME,
  DISPATCH_QUEUE_NAME,
  RECONCILE_QUEUE_NAME,
  ingestQueue,
  dispatchQueue,
  reconcileQueue,
  scheduleDispatchInRedis,
  cancelDispatchInRedis,
  getScheduledTimestamp,
} = require('./jobs/notificationQueue');
const Wish = require('./models/Wish');
const AdminAlert = require('./models/AdminAlert');
const NotificationLog = require('./models/NotificationLog');
const {
  sendTwilioWhatsAppMessage,
  sendWappflyWhatsAppMessage,
  applySendSuccessToLog,
  syncPendingTwilioStatuses,
  isTimeoutError,
} = require('./services/whatsappService');

console.log('====================================================');
console.log('   CelebrateMate Distributed Worker & Scheduler     ');
console.log('====================================================');

function getModelByType(entityType) {
  if (entityType === 'wish') return Wish;
  if (entityType === 'adminAlert') return AdminAlert;
  return null;
}

function isConfiguredToken(val, placeholderPrefix = 'your_') {
  return Boolean(val && !String(val).trim().startsWith(placeholderPrefix));
}

function buildPayloadFromDoc(entityType, doc) {
  if (entityType === 'wish') {
    return {
      recipientLabel: `${doc.contactName} (${doc.phoneNumber})`,
      phoneNumber: doc.phoneNumber,
      messageText: doc.generatedMessage,
      channels: doc.channels,
      linkField: { wishId: doc._id, adminAlertId: null },
    };
  }
  const messageText = `Admin Alert: ${doc.title}. Time: ${doc.scheduledTime}. Notes: ${doc.notes || 'None'}`;
  return {
    recipientLabel: `${doc.adminName} (${doc.adminPhoneNumber})`,
    phoneNumber: doc.adminPhoneNumber,
    messageText,
    channels: doc.channels,
    linkField: { wishId: null, adminAlertId: doc._id },
  };
}

/**
 * On worker startup, ensures any upcoming (or recently due within 15 min) PENDING
 * Wish or AdminAlert in MongoDB has a corresponding scheduled job in Redis.
 */
async function recoverPendingEvents() {
  const [pendingWishes, pendingAlerts] = await Promise.all([
    Wish.find({ status: 'PENDING' }),
    AdminAlert.find({ status: 'PENDING' }),
  ]);

  const MAX_PAST_GRACE_MS = 15 * 60 * 1000;
  let scheduledCount = 0;
  let skippedExpired = 0;

  const isWithinGraceOrFuture = (doc) => {
    const targetMs = getScheduledTimestamp(doc.scheduledDate, doc.scheduledTime);
    if (targetMs === null) return false;
    return Date.now() - targetMs <= MAX_PAST_GRACE_MS;
  };

  for (const wish of pendingWishes) {
    if (!isWithinGraceOrFuture(wish)) {
      skippedExpired += 1;
      continue;
    }
    await scheduleDispatchInRedis('wish', wish);
    scheduledCount += 1;
  }
  for (const alert of pendingAlerts) {
    if (!isWithinGraceOrFuture(alert)) {
      skippedExpired += 1;
      continue;
    }
    await scheduleDispatchInRedis('adminAlert', alert);
    scheduledCount += 1;
  }

  console.log(
    `[Worker Recovery] Synced ${scheduledCount} pending item(s) into Redis (skipped ${skippedExpired} expired past-due item(s)).`
  );
}

connectDB()
  .then(async () => {
    console.log('[Worker] Connected to MongoDB.');

    // 1. Ingest Worker: receives raw events from server.js and schedules/cancels in Redis
    const ingestWorker = new Worker(
      INGEST_QUEUE_NAME,
      async (job) => {
        const { entityType, action, entityId, scheduleVersion } = job.data;
        const Model = getModelByType(entityType);
        if (!Model || !entityId) {
          return { ignored: true, reason: 'invalid_event' };
        }

        if (action === 'cancel') {
          const removed = await cancelDispatchInRedis(entityType, entityId, scheduleVersion || 10);
          console.log(`[Ingest Worker] Cancelled ${entityType} ${entityId} (removed ${removed} Redis job(s)).`);
          return { cancelled: true, removed };
        }

        if (action === 'schedule') {
          const doc = await Model.findById(entityId);
          if (!doc) {
            return { ignored: true, reason: 'document_not_found' };
          }
          if (doc.status !== 'PENDING') {
            return { ignored: true, reason: `status_is_${doc.status}` };
          }
          await scheduleDispatchInRedis(entityType, doc);
          return { scheduled: true, entityType, entityId, scheduleVersion: doc.scheduleVersion || 1 };
        }

        return { ignored: true, reason: 'unknown_action' };
      },
      {
        connection: redisConnection,
        concurrency: 10,
      }
    );

    // 2. Dispatch Worker: executes due WhatsApp notifications with atomic claim & idempotency
    const dispatchWorker = new Worker(
      DISPATCH_QUEUE_NAME,
      async (job) => {
        const { entityType, entityId, scheduleVersion = 1, logId: existingLogId, twilioSid: alreadySentSid } = job.data;
        const Model = getModelByType(entityType);
        if (!Model || !entityId) {
          return { skipped: true, reason: 'invalid_dispatch_payload' };
        }

        console.log(
          `\n[Dispatch Worker] Processing ${entityType}:${entityId} (Job ${job.id}, Attempt ${job.attemptsMade + 1}/${job.opts?.attempts || 1})`
        );

        // Fast-path if Twilio already accepted the message on an earlier attempt and only DB finalize failed
        if (alreadySentSid) {
          if (existingLogId) {
            const existingLog = await NotificationLog.findById(existingLogId);
            if (existingLog && !existingLog.twilioSid) {
              await applySendSuccessToLog(existingLog, {
                sid: alreadySentSid,
                status: existingLog.deliveryStatus || 'queued',
                hasStatusCallback: true,
              });
            }
          }
          await Model.findByIdAndUpdate(entityId, { status: 'FIRED', claimedJobId: null });
          console.log(`[Dispatch Worker] Finalized already-dispatched ${entityType}:${entityId} (SID: ${alreadySentSid}).`);
          return { success: true, recoveredFromDbBlip: true };
        }

        // Atomic claim prevents duplicate execution across concurrent workers or retries
        const versionFilter =
          scheduleVersion === 1
            ? { $or: [{ scheduleVersion: 1 }, { scheduleVersion: { $exists: false } }] }
            : { scheduleVersion };

        const claimed = await Model.findOneAndUpdate(
          {
            _id: entityId,
            $and: [
              versionFilter,
              {
                $or: [
                  { status: 'PENDING' },
                  { status: 'PROCESSING', claimedJobId: job.id },
                ],
              },
            ],
          },
          { $set: { status: 'PROCESSING', claimedJobId: job.id } },
          { returnDocument: 'after' }
        );

        if (!claimed) {
          console.log(`[Dispatch Worker] Skipping ${entityType}:${entityId} (already claimed, deleted, or stale version).`);
          return { skipped: true, reason: 'already_claimed_or_stale' };
        }

        const payload = buildPayloadFromDoc(entityType, claimed);
        if (payload.channels?.whatsapp === false) {
          await Model.findByIdAndUpdate(entityId, { status: 'FIRED', claimedJobId: null });
          return { success: true, whatsappDisabled: true };
        }

        // Reuse one NotificationLog across retries
        let log = existingLogId ? await NotificationLog.findById(existingLogId) : null;
        if (!log) {
          log = await NotificationLog.create({
            recipient: payload.recipientLabel,
            phoneNumber: payload.phoneNumber,
            channel: 'WhatsApp',
            message: payload.messageText,
            status: 'Pending',
            dispatchType: 'BullMQ Worker (Twilio WhatsApp)',
            ...payload.linkField,
          });
          await job.updateData({ ...job.data, logId: log._id.toString() });
        }

        try {
          const twilioRes = await sendTwilioWhatsAppMessage(payload.phoneNumber, payload.messageText, {
            logId: log._id.toString(),
            timeoutMs: 15000,
          });

          // Persist SID in BullMQ job data before DB save so retries never resend to Twilio
          await job.updateData({
            ...job.data,
            logId: log._id.toString(),
            twilioSid: twilioRes.sid,
          });

          await applySendSuccessToLog(log, twilioRes, {
            twilioSid: twilioRes.sid,
            attempt: job.attemptsMade + 1,
            entityType,
          });
        } catch (twErr) {
          console.warn(`[Dispatch Worker] Twilio attempt failed for ${entityType}:${entityId}: ${twErr.message}`);

          // Only fallback to Wappfly on non-timeout errors when real Wappfly token is configured
          const canFallbackWappfly =
            !isTimeoutError(twErr) && isConfiguredToken(process.env.WAPPFLY_API_TOKEN);

          if (canFallbackWappfly) {
            try {
              const wappflyRes = await sendWappflyWhatsAppMessage(payload.phoneNumber, payload.messageText);
              log.dispatchType = 'BullMQ Worker (Wappfly WhatsApp)';
              await applySendSuccessToLog(log, wappflyRes, {
                attempt: job.attemptsMade + 1,
                entityType,
              });
            } catch (fallbackErr) {
              log.status = 'Failed';
              log.deliveryStatus = 'failed';
              log.errorDetails = fallbackErr.message;
              await log.save();
              throw fallbackErr;
            }
          } else {
            log.status = 'Failed';
            log.deliveryStatus = 'failed';
            log.errorDetails = twErr.message;
            await log.save();
            throw twErr;
          }
        }

        await Model.findByIdAndUpdate(entityId, { status: 'FIRED', claimedJobId: null });
        console.log(`[Dispatch Worker] ${entityType}:${entityId} marked as FIRED.`);
        return { success: true, entityType, entityId };
      },
      {
        connection: redisConnection,
        concurrency: 5,
        lockDuration: 60000, // 60s lock > 15s external API timeout
      }
    );

    // 3. Reconciliation Worker: BullMQ Job Scheduler replacing node-cron for missed 2->1 webhooks
    const reconcileWorker = new Worker(
      RECONCILE_QUEUE_NAME,
      async () => {
        if (
          !isConfiguredToken(process.env.TWILIO_ACCOUNT_SID) ||
          !isConfiguredToken(process.env.TWILIO_AUTH_TOKEN)
        ) {
          return { skipped: true, reason: 'twilio_not_configured' };
        }
        const summary = await syncPendingTwilioStatuses({ limit: 50 });
        if (summary.updated > 0) {
          console.log(`[Reconcile Worker] Synced ${summary.updated}/${summary.checked} Twilio log(s).`);
        }
        return summary;
      },
      {
        connection: redisConnection,
        concurrency: 1,
      }
    );

    await reconcileQueue.upsertJobScheduler(
      'twilio-status-reconciliation',
      { every: 5 * 60 * 1000 },
      { name: 'reconcile-twilio-statuses', data: {} }
    );

    // Run startup recovery for any PENDING DB records missing from Redis
    await recoverPendingEvents();

    // Lifecycle logging
    ingestWorker.on('ready', () => {
      console.log(`[Worker] Ingest Worker ready on "${INGEST_QUEUE_NAME}".`);
    });
    dispatchWorker.on('ready', () => {
      console.log(`[Worker] Dispatch Worker ready on "${DISPATCH_QUEUE_NAME}".`);
    });
    reconcileWorker.on('ready', () => {
      console.log(`[Worker] Reconcile Worker ready on "${RECONCILE_QUEUE_NAME}".`);
    });

    dispatchWorker.on('completed', (job) => {
      console.log(`[Dispatch Worker] Completed job ${job.id}`);
    });

    dispatchWorker.on('failed', async (job, err) => {
      const maxAttempts = job?.opts?.attempts || 1;
      console.error(
        `[Dispatch Worker] Failed job ${job?.id} (attempt ${job?.attemptsMade}/${maxAttempts}): ${err.message}`
      );
      if (job && job.attemptsMade >= maxAttempts && job.data?.entityId && job.data?.entityType) {
        const Model = getModelByType(job.data.entityType);
        if (Model) {
          try {
            await Model.findOneAndUpdate(
              { _id: job.data.entityId, claimedJobId: job.id },
              { $set: { status: 'FAILED', claimedJobId: null } }
            );
            console.log(
              `[Dispatch Worker] ${job.data.entityType}:${job.data.entityId} permanently marked FAILED after max retries.`
            );
          } catch (dbErr) {
            console.error('[Dispatch Worker] Error marking FAILED:', dbErr.message);
          }
        }
      }
    });

    const onWorkerError = (name) => (err) => {
      console.error(`[${name} Error]:`, err);
    };
    ingestWorker.on('error', onWorkerError('Ingest Worker'));
    dispatchWorker.on('error', onWorkerError('Dispatch Worker'));
    reconcileWorker.on('error', onWorkerError('Reconcile Worker'));

    const shutdown = async () => {
      console.log('\n[Worker] Gracefully shutting down BullMQ workers and queues...');
      await Promise.allSettled([
        ingestWorker.close(),
        dispatchWorker.close(),
        reconcileWorker.close(),
        ingestQueue.close(),
        dispatchQueue.close(),
        reconcileQueue.close(),
      ]);
      await mongoose.disconnect().catch(() => {});
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })
  .catch((err) => {
    console.error('[Worker Error] Failed to initialize:', err);
    process.exit(1);
  });
