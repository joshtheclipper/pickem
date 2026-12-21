const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/db');
const { requireAdmin } = require('../middleware/auth');
const { fetchScoreboard, fetchNcaabConferences, fetchTeams } = require('../services/espn');
const { syncAndGrade, gradeSpreadProps } = require('../services/grading');
const { parsePoints, POINTS_ERROR, SlateError, saveGames, addSpreadPick, addProp } = require('../services/slate');
const autoSlate = require('../services/autoSlate');
const push = require('../services/push');
const { isPropLocked } = require('./props');

const router = express.Router();

// GET /api/admin/fetch-games?league=NFL&week=1&year=2026
// Pulls the full slate from ESPN so the admin can pick which ones to include.
router.get('/fetch-games', requireAdmin, async (req, res) => {
  const { league, week, year } = req.query;
  if (!league || !week || !year) {
    return res.status(400).json({ error: 'league, week, and year are required' });
  }
  try {
    const events = await fetchScoreboard(league, Number(week), Number(year));
    // Mark which ones are already saved/included in our DB.
    const existing = db
      .prepare('SELECT espn_event_id, included, points, odds_summary FROM games WHERE league = ? AND week = ? AND season_year = ?')
      .all(league, week, year);
    const existingMap = Object.fromEntries(existing.map((e) => [e.espn_event_id, e]));

    const result = events.map((ev) => {
      const saved = existingMap[ev.espn_event_id];
      return {
        ...ev,
        already_saved: !!saved,
        included: saved ? !!saved.included : false,
        points: saved ? saved.points : 1,
        // ESPN drops a game's line once it starts; fall back to the saved one.
        odds_summary: ev.odds_summary || (saved && saved.odds_summary) || null,
      };
    });
    res.json({ games: result });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/admin/conferences - NCAAB Division I conferences for the Games
// tab's conference filter. The list barely changes, so it's cached for a
// day (a failed fetch is retried after a few minutes).
let conferenceCache = null; // { at, list }
router.get('/conferences', requireAdmin, async (req, res) => {
  const ttl = conferenceCache && conferenceCache.list ? 24 * 60 * 60 * 1000 : 3 * 60 * 1000;
  if (!conferenceCache || Date.now() - conferenceCache.at >= ttl) {
    let list = null;
    try {
      list = await fetchNcaabConferences();
    } catch (err) {
      console.error('conferences: ESPN lookup failed:', err.message);
    }
    conferenceCache = { at: Date.now(), list: list || (conferenceCache && conferenceCache.list) || null };
  }
  if (!conferenceCache.list) return res.status(502).json({ error: 'Couldn’t load conferences from ESPN' });
  res.json({ conferences: conferenceCache.list });
});

// The games-table columns for an ESPN event as sent by the admin page.
// POST /api/admin/select-games  { games: [ {espn_event_id, league, ...}, ... ] }
// Saves the admin's chosen subset (10-15 games) as the official challenge slate for that week.
router.post('/select-games', requireAdmin, (req, res) => {
  const { games } = req.body || {};
  if (!Array.isArray(games) || games.length === 0) {
    return res.status(400).json({ error: 'games array is required' });
  }
  if (games.some((g) => parsePoints(g.points, 1) === null)) {
    return res.status(400).json({ error: POINTS_ERROR });
  }

  saveGames(games.map((g) => ({ ...g, points: parsePoints(g.points, 1) })));

  res.json({ ok: true, saved: games.length });
});

// POST /api/admin/remove-game { id | espn_event_id, force? }
// Takes a game out of the slate. Picks already made on it would still count
// in the standings, so once there are any this needs force, which deletes
// them too — the client confirms that with the admin first, same as
// /props/remove.
router.post('/remove-game', requireAdmin, (req, res) => {
  const { id, espn_event_id, force } = req.body || {};
  if (!id && !espn_event_id) return res.status(400).json({ error: 'id or espn_event_id is required' });
  const game = id
    ? db.prepare('SELECT id, away_team_abbr, home_team_abbr FROM games WHERE id = ?').get(id)
    : db.prepare('SELECT id, away_team_abbr, home_team_abbr FROM games WHERE espn_event_id = ?').get(String(espn_event_id));
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const pickCount = db.prepare('SELECT COUNT(*) AS c FROM picks WHERE game_id = ?').get(game.id).c;
  if (pickCount > 0 && !force) {
    return res.status(400).json({
      error: `${game.away_team_abbr} @ ${game.home_team_abbr} has ${pickCount} pick${pickCount === 1 ? '' : 's'} on it. Removing it also deletes those picks.`,
      needs_force: true,
    });
  }
  db.transaction(() => {
    if (pickCount > 0) db.prepare('DELETE FROM picks WHERE game_id = ?').run(game.id);
    db.prepare('UPDATE games SET included = 0 WHERE id = ?').run(game.id);
  })();
  res.json({ ok: true, deleted_picks: pickCount });
});

// POST /api/admin/sync - manually trigger a score sync + grading pass
router.post('/sync', requireAdmin, async (req, res) => {
  try {
    const result = await syncAndGrade();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/games/:id/picks - every player's pick on a single game
// (or null if they haven't picked), regardless of lock status. Used by the
// admin "Manage picks" panel so picks can be corrected at any time.
router.get('/games/:id/picks', requireAdmin, (req, res) => {
  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const rows = db
    .prepare(
      `SELECT u.id AS user_id, u.username, p.pick, p.is_correct, p.admin_overridden, p.admin_edited_at
       FROM users u
       LEFT JOIN picks p ON p.user_id = u.id AND p.game_id = ?
       ORDER BY u.username ASC`
    )
    .all(req.params.id);

  res.json({ game, picks: rows });
});

// POST /api/admin/picks/edit  { game_id, user_id, pick: 'home'|'away' }
// Admin override: sets or changes a player's pick on a game regardless of
// whether picks are locked. If the game is already final, the pick is
// re-graded immediately rather than waiting for the next sync (the sync job
// only grades picks where is_correct IS NULL, so a correction here would
// otherwise be silently skipped).
router.post('/picks/edit', requireAdmin, (req, res) => {
  const { game_id, user_id, pick } = req.body || {};
  if (!game_id || !user_id || !['home', 'away'].includes(pick)) {
    return res.status(400).json({ error: "game_id, user_id, and pick ('home'|'away') are required" });
  }

  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(game_id);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(user_id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  let isCorrect = null;
  if (game.status === 'final' && game.winner) {
    isCorrect = game.winner === 'tie' ? 0 : pick === game.winner ? 1 : 0;
  }

  const existing = db.prepare('SELECT id FROM picks WHERE user_id = ? AND game_id = ?').get(user_id, game_id);
  if (existing) {
    db.prepare(
      "UPDATE picks SET pick = ?, is_correct = ?, admin_overridden = 1, admin_edited_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
    ).run(
      pick,
      isCorrect,
      existing.id
    );
  } else {
    db.prepare(
      "INSERT INTO picks (user_id, game_id, pick, is_correct, admin_overridden, admin_edited_at) VALUES (?, ?, ?, ?, 1, datetime('now'))"
    ).run(
      user_id,
      game_id,
      pick,
      isCorrect
    );
  }

  res.json({ ok: true, is_correct: isCorrect });
});

// GET /api/admin/props/:id/picks - every player's answer on a single prop
// (or null if they haven't answered), regardless of lock status. Prop
// counterpart of GET /games/:id/picks for the Manage picks tab.
router.get('/props/:id/picks', requireAdmin, (req, res) => {
  const prop = db.prepare('SELECT * FROM props WHERE id = ?').get(req.params.id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });

  const rows = db
    .prepare(
      `SELECT u.id AS user_id, u.username, pp.answer, pp.is_correct, pp.admin_overridden, pp.admin_edited_at
       FROM users u
       LEFT JOIN prop_picks pp ON pp.user_id = u.id AND pp.prop_id = ?
       ORDER BY u.username ASC`
    )
    .all(req.params.id);

  res.json({ prop, picks: rows });
});

// The answers a prop takes: home/away for a spread pick, yes/no otherwise.
function propAnswers(prop) {
  return prop.kind === 'spread' ? ['home', 'away'] : ['yes', 'no'];
}

// POST /api/admin/prop-picks/edit  { prop_id, user_id, answer: 'yes'|'no' (or 'home'|'away' on a spread pick) }
// Admin override for a prop answer, same rules as /picks/edit: works
// whether or not the prop has locked, and an already-graded prop re-grades
// the edited answer on the spot.
router.post('/prop-picks/edit', requireAdmin, (req, res) => {
  const { prop_id, user_id, answer } = req.body || {};
  if (!prop_id || !user_id || !answer) {
    return res.status(400).json({ error: 'prop_id, user_id, and answer are required' });
  }

  const prop = db.prepare('SELECT * FROM props WHERE id = ?').get(prop_id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });
  if (!propAnswers(prop).includes(answer)) {
    return res.status(400).json({ error: `answer must be ${propAnswers(prop).map((a) => `'${a}'`).join(' or ')}` });
  }

  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(user_id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const isCorrect = prop.status === 'closed' && prop.correct_answer ? (answer === prop.correct_answer ? 1 : 0) : null;

  const existing = db.prepare('SELECT id FROM prop_picks WHERE user_id = ? AND prop_id = ?').get(user_id, prop_id);
  if (existing) {
    db.prepare(
      "UPDATE prop_picks SET answer = ?, is_correct = ?, admin_overridden = 1, admin_edited_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
    ).run(answer, isCorrect, existing.id);
  } else {
    db.prepare(
      "INSERT INTO prop_picks (user_id, prop_id, answer, is_correct, admin_overridden, admin_edited_at) VALUES (?, ?, ?, ?, 1, datetime('now'))"
    ).run(user_id, prop_id, answer, isCorrect);
  }

  res.json({ ok: true, is_correct: isCorrect });
});

// POST /api/admin/props  { league, week, season_year, question, locks_at?, points? }
//   or, for a spread pick: { kind: 'spread', league, week, season_year, game, home_line, points? }
// Creates a free-text yes/no prop question, or a spread pick on one game.
// `game` is the ESPN event from the admin page's game list; home_line is
// the home team's half-point line. A line that differs from ESPN's is
// flagged as an alt line (re-checked on every score sync as ESPN's line
// moves). The pick locks at the game's kickoff. One spread pick per game.
router.post('/props', requireAdmin, (req, res) => {
  const { league, week, season_year, locks_at } = req.body || {};
  const isSpread = req.body && req.body.kind === 'spread';
  const { question } = req.body || {};
  if (!league || !week || !season_year || (!isSpread && (!question || !String(question).trim()))) {
    return res.status(400).json({ error: 'league, week, season_year, and question are required' });
  }
  const points = parsePoints(req.body.points, 1);
  if (points === null) return res.status(400).json({ error: POINTS_ERROR });

  try {
    const id = isSpread
      ? addSpreadPick({ league, week, season_year, game: req.body.game, home_line: req.body.home_line, points })
      : addProp({ league, week, season_year, question, locks_at, points });
    res.json({ ok: true, id });
  } catch (err) {
    if (err instanceof SlateError) return res.status(400).json({ error: err.message });
    throw err;
  }
});

// GET /api/admin/props?league=&week=&year= - list props for a week (admin view, includes closed ones)
router.get('/props', requireAdmin, (req, res) => {
  const { league, week, year } = req.query;
  if (!league || !week || !year) {
    return res.status(400).json({ error: 'league, week, and year are required' });
  }
  const props = db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM prop_picks pp WHERE pp.prop_id = p.id) AS pick_count,
         g.espn_event_id, g.home_team_abbr, g.away_team_abbr, g.home_team_logo, g.away_team_logo,
         g.start_time AS game_start, g.status AS game_status, g.home_score, g.away_score
       FROM props p
       LEFT JOIN games g ON g.id = p.game_id
       WHERE p.league = ? AND p.week = ? AND p.season_year = ? AND p.included = 1
       ORDER BY p.created_at ASC`
    )
    .all(league, week, year);
  res.json({ props });
});

// POST /api/admin/props/grade  { id, correct_answer: 'yes'|'no' (or 'home'|'away' on a spread pick) }
// Grades every pick submitted on this prop and closes it. Safe to call again
// on an already-closed prop to change the grade — every pick is re-scored
// against the new answer, so the leaderboard corrects itself on the next load.
// Spread picks grade themselves; this is the manual override for them.
router.post('/props/grade', requireAdmin, (req, res) => {
  const { id, correct_answer } = req.body || {};
  if (!id || !correct_answer) {
    return res.status(400).json({ error: 'id and correct_answer are required' });
  }
  const prop = db.prepare('SELECT * FROM props WHERE id = ?').get(id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });
  if (!propAnswers(prop).includes(correct_answer)) {
    return res.status(400).json({ error: `correct_answer must be ${propAnswers(prop).map((a) => `'${a}'`).join(' or ')}` });
  }

  const tx = db.transaction(() => {
    db.prepare("UPDATE props SET status = 'closed', correct_answer = ? WHERE id = ?").run(correct_answer, id);
    const picks = db.prepare('SELECT id, answer FROM prop_picks WHERE prop_id = ?').all(id);
    for (const p of picks) {
      const isCorrect = p.answer === correct_answer ? 1 : 0;
      db.prepare("UPDATE prop_picks SET is_correct = ?, updated_at = datetime('now') WHERE id = ?").run(isCorrect, p.id);
    }
  });
  tx();

  res.json({ ok: true });
});

// POST /api/admin/props/ungrade  { id }
// Reverses a grade: reopens the prop and resets every pick's is_correct back
// to NULL, so it drops out of the leaderboard until it's graded again. A
// spread pick on a final game is graded again from the score right away.
router.post('/props/ungrade', requireAdmin, (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id is required' });
  const prop = db.prepare('SELECT id FROM props WHERE id = ?').get(id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });

  const tx = db.transaction(() => {
    db.prepare("UPDATE props SET status = 'open', correct_answer = NULL WHERE id = ?").run(id);
    db.prepare("UPDATE prop_picks SET is_correct = NULL, updated_at = datetime('now') WHERE prop_id = ?").run(id);
  });
  tx();
  gradeSpreadProps();

  res.json({ ok: true });
});

// POST /api/admin/props/edit  { id, question?, locks_at?, points? }
// Fix a prop's wording, lock time or point value. Only the fields sent are
// touched, and grading is left untouched — changing the answer is
// /props/grade's job. A new point value applies to the standings right
// away, graded or not.
router.post('/props/edit', requireAdmin, (req, res) => {
  const { id, question, locks_at, points } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id is required' });
  const prop = db.prepare('SELECT id, kind FROM props WHERE id = ?').get(id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });
  if (prop.kind === 'spread' && (question !== undefined || locks_at !== undefined)) {
    return res.status(400).json({ error: 'A spread pick’s game and line can’t be changed. Delete it and add a new one.' });
  }

  const fields = [];
  const params = [];
  if (question !== undefined) {
    if (!String(question).trim()) return res.status(400).json({ error: 'question cannot be empty' });
    fields.push('question = ?');
    params.push(String(question).trim());
  }
  if (locks_at !== undefined) {
    fields.push('locks_at = ?');
    params.push(locks_at || null);
  }
  if (points !== undefined) {
    const n = parsePoints(points, null);
    if (n === null) return res.status(400).json({ error: POINTS_ERROR });
    fields.push('points = ?');
    params.push(n);
  }
  if (fields.length === 0) return res.status(400).json({ error: 'nothing to update' });

  params.push(id);
  db.prepare(`UPDATE props SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  res.json({ ok: true });
});

// POST /api/admin/props/remove { id, force? }
// With no picks on it, the prop is just hidden (included = 0). Once picks
// exist, removing it also throws away those picks (which count toward the
// leaderboard), so that needs an explicit force flag — the client confirms
// it with the admin first. prop_picks cascades on delete.
router.post('/props/remove', requireAdmin, (req, res) => {
  const { id, force } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id is required' });
  const prop = db.prepare('SELECT id FROM props WHERE id = ?').get(id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });

  const pickCount = db.prepare('SELECT COUNT(*) AS c FROM prop_picks WHERE prop_id = ?').get(id).c;
  if (pickCount > 0 && !force) {
    return res.status(400).json({
      error: `This prop has ${pickCount} pick${pickCount === 1 ? '' : 's'} on it. Deleting it will also delete those picks.`,
      needs_force: true,
    });
  }

  if (pickCount > 0) {
    db.prepare('DELETE FROM props WHERE id = ?').run(id);
  } else {
    db.prepare('UPDATE props SET included = 0 WHERE id = ?').run(id);
  }
  res.json({ ok: true });
});

// GET /api/admin/users - list all players, with their photo and whether
// any device of theirs gets push notifications (so a pick reminder can
// reach them).
router.get('/users', requireAdmin, (req, res) => {
  const users = db
    .prepare(
      `SELECT u.id, u.username, u.is_admin, u.created_at, a.updated_at AS avatar_v,
         EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id) AS has_push
       FROM users u LEFT JOIN user_avatars a ON a.user_id = u.id
       ORDER BY u.username COLLATE NOCASE`
    )
    .all()
    .map((u) => ({ ...u, is_admin: !!u.is_admin, has_push: !!u.has_push }));
  res.json({ users });
});

// POST /api/admin/users/remove { id }
// Permanently deletes a player's account. Their picks and prop picks cascade
// with it (ON DELETE CASCADE), so this also erases their leaderboard history
// — the client confirms this with the admin before calling it.
router.post('/users/remove', requireAdmin, (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id is required' });
  if (Number(id) === req.user.id) {
    return res.status(400).json({ error: "You can't delete your own account" });
  }
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});

// POST /api/admin/users/set-pin  { id, new_pin }
// Resets a player's PIN on their behalf (e.g. they forgot it) — unlike the
// self-service Account page, this doesn't require knowing the current PIN.
router.post('/users/set-pin', requireAdmin, (req, res) => {
  const { id, new_pin } = req.body || {};
  if (!id || !new_pin) {
    return res.status(400).json({ error: 'id and new_pin are required' });
  }
  if (Number(id) === req.user.id) {
    return res.status(400).json({ error: 'Change your own PIN from the Settings tab' });
  }
  if (String(new_pin).length < 4) {
    return res.status(400).json({ error: 'PIN must be at least 4 characters' });
  }
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const pinHash = bcrypt.hashSync(String(new_pin), 10);
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(pinHash, id);
  res.json({ ok: true });
});

// POST /api/admin/users/make-admin  { id }
// Only one admin exists at a time, so this demotes whoever currently holds
// it and promotes the target user in the same transaction. Note this
// doesn't invalidate any already-issued JWTs — is_admin is baked into the
// token at login (see middleware/auth.js), so both the outgoing and
// incoming admin need to log out and back in for their session to reflect
// the change. The caller (the current admin) is logged out client-side
// immediately after this succeeds to avoid running on a stale token.
router.post('/users/make-admin', requireAdmin, (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id is required' });
  if (Number(id) === req.user.id) {
    return res.status(400).json({ error: "You're already the commissioner" });
  }
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const tx = db.transaction(() => {
    db.prepare('UPDATE users SET is_admin = 0 WHERE is_admin = 1').run();
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(id);
  });
  tx();

  res.json({ ok: true });
});

// POST /api/admin/remind  { kind: 'game'|'prop', id, user_id }
// The commissioner taps a name in a game's or prop's "Waiting on" list to
// push that player a reminder to pick it. Only while it's still open, only
// to a player who hasn't picked it, and once an hour per player per item
// (see services/push.js).
router.post('/remind', requireAdmin, async (req, res) => {
  const { kind, id, user_id } = req.body || {};
  if (!['game', 'prop'].includes(kind) || !id || !user_id) {
    return res.status(400).json({ error: 'kind, id and user_id are required' });
  }
  if (!push.enabled) return res.status(400).json({ error: 'Notifications aren’t set up on this server' });
  const player = db.prepare('SELECT id, username FROM users WHERE id = ?').get(user_id);
  if (!player) return res.status(404).json({ error: 'Player not found' });

  const etTime = (iso) => new Date(iso).toLocaleString('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit',
  }) + ' ET';
  let label;
  let when = null;
  if (kind === 'game') {
    const g = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!g) return res.status(404).json({ error: 'Game not found' });
    if (g.status !== 'scheduled' || new Date(g.start_time) <= new Date()) {
      return res.status(400).json({ error: 'This game has already started' });
    }
    if (db.prepare('SELECT 1 FROM picks WHERE user_id = ? AND game_id = ?').get(user_id, id)) {
      return res.status(400).json({ error: `${player.username} has already picked this game` });
    }
    label = `${g.away_team_abbr} @ ${g.home_team_abbr}`;
    when = etTime(g.start_time);
  } else {
    const p = db.prepare('SELECT * FROM props WHERE id = ?').get(id);
    if (!p) return res.status(404).json({ error: 'Prop not found' });
    if (isPropLocked(p)) return res.status(400).json({ error: 'This one has already locked' });
    if (db.prepare('SELECT 1 FROM prop_picks WHERE user_id = ? AND prop_id = ?').get(user_id, id)) {
      return res.status(400).json({ error: `${player.username} has already answered this one` });
    }
    label = p.question.length > 70 ? `${p.question.slice(0, 67)}…` : p.question;
    if (p.locks_at) when = etTime(p.locks_at);
  }

  if (push.nudgedRecently(kind, id, player.id)) {
    return res.status(429).json({ error: `You already reminded ${player.username} about this in the last hour` });
  }
  const hasDevice = db.prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ?').get(player.id);
  if (!hasDevice) {
    return res.status(400).json({ error: `${player.username} hasn’t turned on notifications` });
  }
  const { sent } = await push.sendPickNudge({ kind, itemId: Number(id), userId: player.id, label, when });
  if (!sent) return res.status(502).json({ error: `Couldn’t reach ${player.username}’s devices. Try again later.` });
  res.json({ ok: true, sent });
});

// --- Auto-slate (services/autoSlate.js) ---
// A SlateError is the admin's mistake (a bad setting, a run that can't be
// changed any more) and comes back as a 400 with its message.
const slateRoute = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err instanceof SlateError) return res.status(400).json({ error: err.message });
    console.error('auto-slate:', err);
    res.status(500).json({ error: err.message });
  }
};
const checkLeague = (league) => {
  if (!autoSlate.LEAGUES.includes(league)) throw new SlateError('Unknown league');
  return league;
};

// GET /api/admin/auto-slate - every league's settings (and when it next
// builds/posts) plus the latest runs.
router.get('/auto-slate', requireAdmin, slateRoute(() => {
  const leagues = {};
  for (const lg of autoSlate.LEAGUES) leagues[lg] = { config: autoSlate.getSettings(lg).config, next: autoSlate.nextTimes(lg) };
  return { leagues, runs: autoSlate.recentRuns() };
}));

// A league's teams from ESPN, cached for a day (a failed fetch is retried
// after a few minutes, and the last good list is kept meanwhile).
const teamCache = {}; // league -> { at, list }
async function leagueTeams(league) {
  const hit = teamCache[league];
  const ttl = hit && hit.list ? 24 * 60 * 60 * 1000 : 3 * 60 * 1000;
  if (!hit || Date.now() - hit.at >= ttl) {
    let list = null;
    try {
      list = await fetchTeams(league);
      if (!list.length) list = null;
    } catch (err) {
      console.error(`teams: ESPN lookup failed for ${league}:`, err.message);
    }
    teamCache[league] = { at: Date.now(), list: list || (hit && hit.list) || null };
  }
  return teamCache[league].list;
}

// GET /api/admin/teams?league= - the league's teams, for the Auto-slate
// page's Always/Never include check.
router.get('/teams', requireAdmin, slateRoute(async (req) => {
  const league = checkLeague(req.query.league);
  const teams = await leagueTeams(league);
  if (!teams) throw new Error('Couldn’t load teams from ESPN');
  return { teams };
}));

// The same check the page does before saving: every Always/Never include
// entry has to be one of the league's abbreviations. Skipped when ESPN
// can't be reached, so an outage doesn't block saving the other settings.
async function checkTeams(league, config) {
  const teams = await leagueTeams(league);
  if (!teams || !config) return;
  const known = new Set(teams.map((t) => t.abbr.toUpperCase()));
  for (const [field, label] of [['include_teams', 'Always include'], ['exclude_teams', 'Never include']]) {
    const list = Array.isArray(config[field]) ? config[field] : [];
    const bad = list.map((t) => String(t).trim().toUpperCase()).filter((t) => t && !known.has(t));
    if (bad.length) throw new SlateError(`${label}: ${bad.join(', ')} ${bad.length === 1 ? 'isn’t a' : 'aren’t'} ${league} team abbreviation${bad.length === 1 ? '' : 's'}`);
  }
  const inc = new Set((config.include_teams || []).map((t) => String(t).trim().toUpperCase()));
  const both = (config.exclude_teams || []).map((t) => String(t).trim().toUpperCase()).filter((t) => inc.has(t));
  if (both.length) throw new SlateError(`${both.join(', ')} can’t be in both Always include and Never include`);
}

// POST /api/admin/auto-slate/:league { config } - save a league's settings.
router.post('/auto-slate/:league', requireAdmin, slateRoute(async (req) => {
  const league = checkLeague(req.params.league);
  await checkTeams(league, req.body && req.body.config);
  const config = autoSlate.saveSettings(league, req.body && req.body.config);
  return { config, next: autoSlate.nextTimes(league) };
}));

// GET /api/admin/auto-slate/pending?league=&week=&year= - a "Wait for me"
// run waiting for this week's Slate screen, or { run: null }.
router.get('/auto-slate-pending', requireAdmin, slateRoute((req) => {
  const league = checkLeague(req.query.league);
  return { run: autoSlate.pendingRun(league, Number(req.query.year), Number(req.query.week)) };
}));

// POST /api/admin/auto-slate/runs/:id/(posted|discard) - the admin saved
// the Slate screen it filled in, or dismissed it.
router.post('/auto-slate/runs/:id/:action', requireAdmin, slateRoute((req) => {
  const act = { posted: autoSlate.markPosted, discard: autoSlate.discard }[req.params.action];
  if (!act) throw new SlateError('Unknown action');
  return { run: act(Number(req.params.id)) };
}));

// POST /api/admin/quick-slate { league, week, year } - this week's picks by
// the league's slate rules. Saves nothing; the Slate screen checks them.
router.post('/quick-slate', requireAdmin, slateRoute(async (req) => {
  const { league, week, year } = req.body || {};
  checkLeague(league);
  if (!Number.isInteger(Number(week)) || !Number.isInteger(Number(year))) throw new SlateError('week and year are required');
  return { plan: await autoSlate.quickPlan(league, Number(week), Number(year)) };
}));

// GET /api/admin/overview?league=&week=&year= - the Admin home screen: this
// week's saved slate, the league's auto-slate, and the player count.
router.get('/overview', requireAdmin, slateRoute((req) => {
  const league = checkLeague(req.query.league);
  const week = Number(req.query.week);
  const year = Number(req.query.year);
  const games = db
    .prepare('SELECT COUNT(*) AS n, MIN(start_time) AS first FROM games WHERE league = ? AND season_year = ? AND week = ? AND included = 1')
    .get(league, year, week);
  const props = db
    .prepare("SELECT SUM(kind = 'spread') AS spreads, SUM(kind = 'prop') AS props, MIN(locks_at) AS first FROM props WHERE league = ? AND season_year = ? AND week = ? AND included = 1")
    .get(league, year, week);
  const { config } = autoSlate.getSettings(league);
  const pending = autoSlate.pendingRun(league, year, week);
  const scheduled = db
    .prepare("SELECT id, post_at FROM auto_slate_runs WHERE league = ? AND season_year = ? AND week = ? AND status = 'approved' ORDER BY id DESC LIMIT 1")
    .get(league, year, week);
  return {
    games: games.n,
    spreads: props.spreads || 0,
    props: props.props || 0,
    first_kickoff: [games.first, props.first].filter(Boolean).sort()[0] || null,
    players: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    auto: {
      enabled: config.enabled,
      approval: config.approval,
      next: autoSlate.nextTimes(league),
      waiting: !!pending,
      posts_at: scheduled ? scheduled.post_at : null,
    },
  };
}));

module.exports = router;
