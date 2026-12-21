require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const path = require('path');
const cron = require('node-cron');

const authRoutes = require('./routes/auth');
const gamesRoutes = require('./routes/games');
const picksRoutes = require('./routes/picks');
const propsRoutes = require('./routes/props');
const leaderboardRoutes = require('./routes/leaderboard');
const adminRoutes = require('./routes/admin');
const pushRoutes = require('./routes/push');
const avatarRoutes = require('./routes/avatars');
const reportRoutes = require('./routes/reports');
const reports = require('./services/reports');
const push = require('./services/push');
const autoSlate = require('./services/autoSlate');
const { syncAndGrade, footballIsLive } = require('./services/grading');

const app = express();
const PORT = process.env.PORT || 3000;

// Gzip pages, scripts, styles and API JSON — a fraction of the bytes over a
// phone connection.
app.use(compression());
app.use(express.json());
app.use(cookieParser());

// Static files. Anything requested with a ?v= version (stylesheets and
// scripts — bump the version when the file changes) is cached for a year,
// so moving between pages doesn't re-check them. Icons are cached for a
// week. Pages, and anything without a version, are checked every time so a
// deploy shows up straight away.
app.use(express.static(path.join(__dirname, 'public'), {
  cacheControl: false,
  setHeaders: (res, filePath) => {
    const versioned = res.req && res.req.query && res.req.query.v;
    if (versioned) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    else if (filePath.includes(`${path.sep}icons${path.sep}`)) res.set('Cache-Control', 'public, max-age=604800');
    else res.set('Cache-Control', 'no-cache');
  },
}));

app.use('/api/auth', authRoutes);
app.use('/api/games', gamesRoutes);
app.use('/api/picks', picksRoutes);
app.use('/api/props', propsRoutes);
app.use('/api/leaderboard', leaderboardRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/avatars', avatarRoutes);
app.use('/api/reports', reportRoutes);

app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Pick'em app running at http://localhost:${PORT}`);
});

// Weekly reports the commissioner scheduled go out on the minute. Runs
// even with DISABLE_CRON: it only touches our own database, and a test
// server should publish what was scheduled on it.
cron.schedule('* * * * *', () => {
  try {
    reports.tick();
  } catch (err) {
    console.error('[reports] tick failed:', err.message);
  }
});

// Auto-sync scores so games get graded without anyone needing to click
// "Sync Now": everything every 2 minutes, plus every 30 seconds for NFL/NCAAF
// weeks with a game on, so the live down & distance stays close to the
// action. Disable by setting DISABLE_CRON=true.
if (process.env.DISABLE_CRON !== 'true') {
  let syncing = false; // a slow ESPN response mustn't stack syncs up
  cron.schedule('*/30 * * * * *', async () => {
    if (syncing) return;
    const full = new Date().getSeconds() < 30 && new Date().getMinutes() % 2 === 0;
    if (!full && !footballIsLive()) return;
    syncing = true;
    try {
      const result = await syncAndGrade({ liveFootballOnly: !full });
      if (result.gradedPicks > 0 || (full && result.updatedGames > 0)) {
        console.log(
          `[cron] Synced: ${result.updatedGames} games updated, ${result.gradedPicks} picks graded`
        );
      }
    } catch (err) {
      console.error('[cron] Sync failed:', err.message);
    } finally {
      syncing = false;
    }
  });
  console.log('Auto-sync cron scheduled (every 2 min, every 30s while football is live)');

  // Auto-slate: every minute, build any league whose build time has come
  // and post approved slates that are due (services/autoSlate.js).
  cron.schedule('* * * * *', () => {
    autoSlate.tick().catch((err) => console.error('[auto-slate] tick failed:', err.message));
  });

  // Every 5 min, push a reminder to opted-in players who haven't picked a
  // game kicking off (or a prop locking) within the next hour.
  cron.schedule('*/5 * * * *', async () => {
    try {
      const result = await push.sendKickoffReminders();
      if (result.users > 0) {
        console.log(`[cron] Kickoff reminders: ${result.users} players, ${result.sent} pushes sent`);
      }
    } catch (err) {
      console.error('[cron] Kickoff reminders failed:', err.message);
    }
  });
}
