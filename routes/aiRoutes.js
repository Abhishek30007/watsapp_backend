const express = require('express');
const router = express.Router();
const { generateWish, TONES } = require('../services/aiService');

// @route   POST /api/ai/generate-wish
// @desc    Generate a personalized AI wish using Gemini
router.post('/generate-wish', async (req, res) => {
  const { name, eventType, relationship, tone } = req.body;

  if (!name || !eventType || !relationship) {
    return res.status(400).json({
      success: false,
      message: 'name, eventType, and relationship are required.',
    });
  }

  const validTones = Object.keys(TONES);
  const selectedTone = validTones.includes(tone) ? tone : 'Emotional';

  try {
    const wish = await generateWish(name, eventType, relationship, selectedTone);
    res.json({ success: true, wish, tone: selectedTone });
  } catch (err) {
    console.error('[AI Route Error]:', err.message);
    const status = err.message.includes('GEMINI_API_KEY') ? 503 : 500;
    res.status(status).json({ success: false, message: err.message });
  }
});

module.exports = router;
