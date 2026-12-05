require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const connectDB      = require('./config/db');
const wishRoutes     = require('./routes/wishRoutes');
const aiRoutes       = require('./routes/aiRoutes');
const cardRoutes     = require('./routes/cardRoutes');
const logRoutes      = require('./routes/logRoutes');
const adminAlertRoutes = require('./routes/adminAlertRoutes');
const whatsappRoutes = require('./routes/whatsappRoutes');
const importRoutes = require('./routes/importRoutes');
const { getStatusCallbackUrl } = require('./services/whatsappService');
const { createRedisClient } = require('./config/redis');

const app = express();

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false })); // Required for Twilio webhook payloads

// API Routes
app.use('/api/wishes',   wishRoutes);
app.use('/api/contacts', wishRoutes); // Alias for compatibility
app.use('/api/ai',       aiRoutes);
app.use('/api/card',     cardRoutes);
app.use('/api/logs',     logRoutes);
app.use('/api/admin-alerts', adminAlertRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/import',   importRoutes);

// Basic health check endpoint
app.get('/api/health', async (req, res) => {
  let redisStatus = 'disconnected';
  try {
    const client = createRedisClient();
    const pong = await client.ping();
    if (pong === 'PONG') redisStatus = 'connected';
    await client.quit();
  } catch (err) {
    redisStatus = `error: ${err.message}`;
  }

  res.json({
    status: 'healthy',
    timestamp: new Date(),
    uptime: process.uptime(),
    scheduler: 'BullMQ + Redis (worker.js)',
    redis: redisStatus,
    features: ['WhatsApp', 'AI Wishes', 'Greeting Cards', 'Wish History', 'Bulk CSV Import'],
    integrations: {
      twilio: {
        configured: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && (process.env.TWILIO_WHATSAPP_NUMBER || process.env.TWILIO_PHONE_NUMBER)),
        phoneNumber: process.env.TWILIO_WHATSAPP_NUMBER || process.env.TWILIO_PHONE_NUMBER || 'Not set',
        statusCallbackConfigured: Boolean(getStatusCallbackUrl()),
      },
      wappfly: {
        configured: !!process.env.WAPPFLY_API_TOKEN,
        token: process.env.WAPPFLY_API_TOKEN ? 'Configured' : 'Not set'
      }
    }
  });
});

const PORT = process.env.PORT || 5000;

connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`[Server] CelebrateMate API Producer running on port ${PORT}`);
    console.log(`[Server] Scheduler Mode: Redis + BullMQ (handled by worker.js; node-cron disabled)`);
  });
}).catch(err => {
  console.error('[Server Error] Database connection failed:', err);
  process.exit(1);
});
