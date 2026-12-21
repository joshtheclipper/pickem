const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { leaderboard } = require('../services/standings');

const router = express.Router();

// GET /api/leaderboard - overall totals across everything graded so far
// GET /api/leaderboard?league=NFL - filter to one league
// GET /api/leaderboard?league=NFL&week=3&year=2026 - a single week
// The maths lives in services/standings.js, which the weekly reports share.
router.get('/', requireAuth, (req, res) => {
  const { league, week, year } = req.query;
  res.json(leaderboard({ league, week, year }));
});

module.exports = router;
