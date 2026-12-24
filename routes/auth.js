const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/db');
const { signToken, requireAuth } = require('../middleware/auth');
const reports = require('../services/reports');

const router = express.Router();

const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  maxAge: 90 * 24 * 60 * 60 * 1000, // 90 days
  // secure: true, // enable this once you're running behind HTTPS
};

// Register a new player. The very first user created becomes admin automatically.
router.post('/register', (req, res) => {
  const { username, pin } = req.body || {};
  if (!username || !pin) {
    return res.status(400).json({ error: 'Username and PIN are required' });
  }
  if (String(pin).length < 4) {
    return res.status(400).json({ error: 'PIN must be at least 4 characters' });
  }
  const cleanUsername = String(username).trim();
  if (cleanUsername.length < 2 || cleanUsername.length > 30) {
    return res.status(400).json({ error: 'Username must be 2-30 characters' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(cleanUsername);
  if (existing) {
    return res.status(409).json({ error: 'That username is taken' });
  }

  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  const isFirstUser = userCount === 0;

  const pinHash = bcrypt.hashSync(String(pin), 10);
  const info = db
    .prepare('INSERT INTO users (username, pin_hash, is_admin) VALUES (?, ?, ?)')
    .run(cleanUsername, pinHash, isFirstUser ? 1 : 0);

  const user = { id: info.lastInsertRowid, username: cleanUsername, is_admin: isFirstUser ? 1 : 0 };
  const token = signToken(user);
  res.cookie('token', token, COOKIE_OPTS);
  res.json({ user });
});

router.post('/login', (req, res) => {
  const { username, pin } = req.body || {};
  if (!username || !pin) {
    return res.status(400).json({ error: 'Username and PIN are required' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim());
  if (!user || !bcrypt.compareSync(String(pin), user.pin_hash)) {
    return res.status(401).json({ error: 'Incorrect username or PIN' });
  }
  const token = signToken(user);
  res.cookie('token', token, COOKIE_OPTS);
  res.json({ user: { id: user.id, username: user.username, is_admin: !!user.is_admin } });
});

router.post('/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

// Reads from the DB rather than echoing the JWT, so settings that change
// without a re-login (theme, profile photo) are always current.
router.get('/me', requireAuth, (req, res) => {
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.is_admin, u.theme, u.created_at, u.whats_new_seen, u.whats_new_auto, u.hidden_leagues, u.default_league, u.scroll_to_live, u.report_seen, a.updated_at AS avatar_v
       FROM users u LEFT JOIN user_avatars a ON a.user_id = u.id
       WHERE u.id = ?`
    )
    .get(req.user.id);
  if (!row) return res.status(401).json({ error: 'Account no longer exists' });
  res.json({
    user: {
      ...row,
      is_admin: !!row.is_admin,
      whats_new_auto: !!row.whats_new_auto,
      scroll_to_live: !!row.scroll_to_live,
      hidden_leagues: row.hidden_leagues ? row.hidden_leagues.split(',') : [],
      // The weekly report to pop up, if there's one this player hasn't seen.
      report_unseen: reports.unseenFor(row),
    },
  });
});

// POST /api/auth/leagues  { hidden: ['NCAAB', ...] }
// The Account page's League Visibility switches: which leagues to leave off
// the Picks screen's league tabs. At least one league has to stay shown.
const LEAGUES = ['NFL', 'NCAAF', 'NCAAB'];
router.post('/leagues', requireAuth, (req, res) => {
  const { hidden } = req.body || {};
  if (!Array.isArray(hidden) || hidden.some((l) => !LEAGUES.includes(l))) {
    return res.status(400).json({ error: 'hidden must be a list of leagues' });
  }
  const clean = LEAGUES.filter((l) => hidden.includes(l));
  if (clean.length === LEAGUES.length) {
    return res.status(400).json({ error: 'Keep at least one league showing' });
  }
  db.prepare('UPDATE users SET hidden_leagues = ? WHERE id = ?').run(clean.join(','), req.user.id);
  // A hidden league can't be the default one: that goes back to Smart.
  const { default_league: current } = db.prepare('SELECT default_league FROM users WHERE id = ?').get(req.user.id);
  const default_league = clean.includes(current) ? 'smart' : current;
  if (default_league !== current) {
    db.prepare('UPDATE users SET default_league = ? WHERE id = ?').run(default_league, req.user.id);
  }
  res.json({ ok: true, hidden_leagues: clean, default_league });
});

// POST /api/auth/default-league  { default_league: 'smart' | 'NFL' | 'NCAAF' | 'NCAAB' }
// Which tab the Picks page opens on (see public/js/open-at.js).
router.post('/default-league', requireAuth, (req, res) => {
  const { default_league: next } = req.body || {};
  if (next !== 'smart' && !LEAGUES.includes(next)) {
    return res.status(400).json({ error: 'default_league must be smart or a league' });
  }
  db.prepare('UPDATE users SET default_league = ? WHERE id = ?').run(next, req.user.id);
  res.json({ ok: true, default_league: next });
});

// POST /api/auth/scroll-to-live  { on: true|false }
// Whether the Picks page scrolls down to the live games by itself.
router.post('/scroll-to-live', requireAuth, (req, res) => {
  const { on } = req.body || {};
  if (typeof on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
  db.prepare('UPDATE users SET scroll_to_live = ? WHERE id = ?').run(on ? 1 : 0, req.user.id);
  res.json({ ok: true, scroll_to_live: on });
});

// POST /api/auth/whats-new  { seen?: '<release>', auto?: true|false }
// seen: the player ticked "Hide this next time" on that release's pop-up.
// auto: the Account page switch, whether the pop-up shows after updates.
router.post('/whats-new', requireAuth, (req, res) => {
  const { seen, auto } = req.body || {};
  if (seen === undefined && auto === undefined) return res.status(400).json({ error: 'Nothing to update' });
  if (seen !== undefined) {
    if (typeof seen !== 'string' || !seen || seen.length > 40) return res.status(400).json({ error: 'Bad release name' });
    db.prepare('UPDATE users SET whats_new_seen = ? WHERE id = ?').run(seen, req.user.id);
  }
  if (auto !== undefined) {
    db.prepare('UPDATE users SET whats_new_auto = ? WHERE id = ?').run(auto ? 1 : 0, req.user.id);
  }
  res.json({ ok: true });
});

// POST /api/auth/theme  { theme: 'dark' | 'light' | 'system' }
router.post('/theme', requireAuth, (req, res) => {
  const { theme } = req.body || {};
  if (!['dark', 'light', 'system'].includes(theme)) {
    return res.status(400).json({ error: 'Theme must be dark, light or system' });
  }
  db.prepare('UPDATE users SET theme = ? WHERE id = ?').run(theme, req.user.id);
  res.json({ ok: true, theme });
});

// POST /api/auth/update  { current_pin, new_username?, new_pin? }
// Requires the current PIN to authorize any change, same as changing a
// password on any normal account. Re-issues the session cookie afterward
// since the username is embedded in the JWT.
router.post('/update', requireAuth, (req, res) => {
  const { current_pin, new_username, new_pin } = req.body || {};
  if (!current_pin) {
    return res.status(400).json({ error: 'Enter your current PIN to make changes' });
  }
  if (!new_username && !new_pin) {
    return res.status(400).json({ error: 'Nothing to update' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user || !bcrypt.compareSync(String(current_pin), user.pin_hash)) {
    return res.status(401).json({ error: 'Current PIN is incorrect' });
  }

  let usernameToUse = user.username;
  if (new_username && new_username.trim() !== user.username) {
    const cleanUsername = String(new_username).trim();
    if (cleanUsername.length < 2 || cleanUsername.length > 30) {
      return res.status(400).json({ error: 'Username must be 2-30 characters' });
    }
    const existing = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(cleanUsername, user.id);
    if (existing) {
      return res.status(409).json({ error: 'That username is taken' });
    }
    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(cleanUsername, user.id);
    usernameToUse = cleanUsername;
  }

  if (new_pin) {
    if (String(new_pin).length < 4) {
      return res.status(400).json({ error: 'New PIN must be at least 4 characters' });
    }
    const newHash = bcrypt.hashSync(String(new_pin), 10);
    db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(newHash, user.id);
  }

  const updatedUser = { id: user.id, username: usernameToUse, is_admin: !!user.is_admin };
  const token = signToken(updatedUser);
  res.cookie('token', token, COOKIE_OPTS);
  res.json({ user: updatedUser });
});

module.exports = router;
