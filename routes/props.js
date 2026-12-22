const express = require('express');
const db = require('../db/db');
const { requireAuth } = require('../middleware/auth');
const { islands } = require('./games');
const push = require('../services/push');
const pickReactions = require('../services/pickReactions');

const router = express.Router();

// Spread picks lock at kickoff (locks_at tracks the game's start time), and
// also as soon as ESPN shows the game under way, same as game picks.
const gameStatusStmt = db.prepare('SELECT status FROM games WHERE id = ?');
function isPropLocked(prop, now = new Date()) {
  if (prop.status === 'closed' || (prop.locks_at && new Date(prop.locks_at) <= now)) return true;
  if (prop.kind === 'spread' && prop.game_id) {
    const g = gameStatusStmt.get(prop.game_id);
    if (g && g.status !== 'scheduled') return true;
  }
  return false;
}

function validAnswer(prop, answer) {
  return (prop.kind === 'spread' ? ['home', 'away'] : ['yes', 'no']).includes(answer);
}

// The game fields a spread card needs: teams, logos, live score, and the
// team ids/odds the "View matchup" panel uses.
const SPREAD_GAME_COLS = [
  'start_time', 'status', 'status_detail', 'winner', 'home_score', 'away_score',
  'possession', 'down_distance', 'down_distance_short', 'red_zone', 'last_play',
  'home_team', 'home_team_abbr', 'home_team_logo', 'home_rank', 'home_team_id',
  'away_team', 'away_team_abbr', 'away_team_logo', 'away_rank', 'away_team_id',
  'odds_summary', 'league', 'season_year', 'week',
];
const spreadGameStmt = db.prepare(`SELECT id, ${SPREAD_GAME_COLS.join(', ')} FROM games WHERE id = ?`);

// GET /api/props?league=NFL&week=1&year=2026
router.get('/', requireAuth, (req, res) => {
  const { league, week, year } = req.query;
  if (!league || !week || !year) {
    return res.status(400).json({ error: 'league, week, and year are required' });
  }

  const props = db
    .prepare(
      `SELECT * FROM props WHERE league = ? AND week = ? AND season_year = ? AND included = 1 ORDER BY created_at ASC`
    )
    .all(league, week, year);

  const picks = db
    .prepare(
      `SELECT prop_id, answer, is_correct, locked_in, admin_overridden, admin_edited_at FROM prop_picks WHERE user_id = ? AND prop_id IN (${props.map(() => '?').join(',') || 'NULL'})`
    )
    .all(req.user.id, ...props.map((p) => p.id));

  const pickMap = Object.fromEntries(picks.map((p) => [p.prop_id, p]));
  const island = islands('prop_picks', 'prop_id', props.filter((p) => p.status === 'closed').map((p) => p.id));

  const now = new Date();
  const canSee = props.filter((p) => pickMap[p.id] && (isPropLocked(p, now) || pickMap[p.id].locked_in)); // as in pickToSee
  const reacted = pickReactions.previews('prop', canSee.map((p) => p.id), req.user.id);
  const enriched = props.map((p) => ({
    ...p,
    game: p.kind === 'spread' && p.game_id ? spreadGameStmt.get(p.game_id) || null : null,
    locked: isPropLocked(p, now),
    my_answer: pickMap[p.id] ? pickMap[p.id].answer : null,
    my_answer_correct: pickMap[p.id] ? pickMap[p.id].is_correct : null,
    my_answer_locked: pickMap[p.id] ? !!pickMap[p.id].locked_in : false,
    my_answer_admin_overridden: pickMap[p.id] ? !!pickMap[p.id].admin_overridden : false,
    my_answer_admin_edited_at: pickMap[p.id] ? pickMap[p.id].admin_edited_at : null,
    island_username: island.get(p.id) || null,
    reactions: reacted.get(p.id) || null,
  }));

  res.json({ props: enriched });
});

// POST /api/props/pick  { prop_id, answer: 'yes'|'no' (or 'home'|'away' on a spread pick) }
router.post('/pick', requireAuth, (req, res) => {
  const { prop_id, answer } = req.body || {};
  if (!prop_id || !answer) {
    return res.status(400).json({ error: 'prop_id and answer are required' });
  }

  const prop = db.prepare('SELECT * FROM props WHERE id = ?').get(prop_id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });
  if (!validAnswer(prop, answer)) {
    return res.status(400).json({ error: prop.kind === 'spread' ? "answer must be 'home' or 'away'" : "answer must be 'yes' or 'no'" });
  }

  if (isPropLocked(prop)) {
    return res.status(400).json({ error: 'This prop is locked' });
  }

  const existing = db
    .prepare('SELECT id, locked_in FROM prop_picks WHERE user_id = ? AND prop_id = ?')
    .get(req.user.id, prop_id);

  if (existing && existing.locked_in) {
    return res.status(400).json({ error: 'This pick is locked in and can no longer be changed' });
  }

  if (existing) {
    // Changing an admin-set answer themselves makes it their own again,
    // same as routes/picks.js.
    db.prepare(
      "UPDATE prop_picks SET answer = ?, admin_overridden = 0, admin_edited_at = NULL, updated_at = datetime('now') WHERE id = ?"
    ).run(answer, existing.id);
  } else {
    db.prepare('INSERT INTO prop_picks (user_id, prop_id, answer) VALUES (?, ?, ?)').run(req.user.id, prop_id, answer);
  }

  res.json({ ok: true });
});

// DELETE /api/props/pick  { prop_id }
// Clear an unlocked answer entirely — same deselect affordance as
// DELETE /api/picks.
router.delete('/pick', requireAuth, (req, res) => {
  const { prop_id } = req.body || {};
  if (!prop_id) return res.status(400).json({ error: 'prop_id is required' });

  const prop = db.prepare('SELECT * FROM props WHERE id = ?').get(prop_id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });

  if (isPropLocked(prop)) {
    return res.status(400).json({ error: 'This prop is locked' });
  }

  const existing = db
    .prepare('SELECT id, locked_in FROM prop_picks WHERE user_id = ? AND prop_id = ?')
    .get(req.user.id, prop_id);

  if (existing && existing.locked_in) {
    return res.status(400).json({ error: 'This pick is locked in and can no longer be changed' });
  }

  if (existing) db.prepare('DELETE FROM prop_picks WHERE id = ?').run(existing.id);

  res.json({ ok: true });
});

// POST /api/props/lock  { league, week, year }
// Same bulk "lock in" action as /api/picks/lock, but for prop answers —
// locking is what unlocks pick-to-see for a prop that hasn't closed yet.
router.post('/lock', requireAuth, (req, res) => {
  const { league, week, year } = req.body || {};
  if (!league || !week || !year) {
    return res.status(400).json({ error: 'league, week, and year are required' });
  }

  const result = db
    .prepare(
      `UPDATE prop_picks
       SET locked_in = 1, updated_at = datetime('now')
       WHERE user_id = ? AND locked_in = 0 AND prop_id IN (
         SELECT id FROM props WHERE league = ? AND week = ? AND season_year = ?
       )`
    )
    .run(req.user.id, league, week, year);

  res.json({ ok: true, locked: result.changes });
});

// "Pick-to-see", same rule as GET /api/games/:id/picks: a player sees
// everyone else's answers only once they've answered it themselves (locked
// in, while the prop is still open). No answer, no peek, even once it locks.
// Sets req.prop and req.propLocked for the routes behind it.
function pickToSee(req, res, next) {
  const prop = db.prepare('SELECT * FROM props WHERE id = ?').get(req.params.id);
  if (!prop) return res.status(404).json({ error: 'Prop not found' });

  const propLocked = isPropLocked(prop);

  const myAnswer = db
    .prepare('SELECT locked_in FROM prop_picks WHERE user_id = ? AND prop_id = ?')
    .get(req.user.id, req.params.id);
  if (!myAnswer) {
    return res.status(403).json({
      error: propLocked
        ? 'You didn’t answer this one, so everyone else’s picks stay hidden'
        : 'Make and lock in your answer on this prop to see everyone else’s picks',
      pick_to_see: true,
    });
  }
  if (!propLocked && !myAnswer.locked_in) {
    return res.status(403).json({
      error: 'Lock in your answer on this prop to see everyone else’s picks',
      pick_to_see: true,
    });
  }
  req.prop = prop;
  req.propLocked = propLocked;
  next();
}

// GET /api/props/:id/picks - everyone's answer on a single prop, each with
// its emoji reactions.
router.get('/:id/picks', requireAuth, pickToSee, (req, res) => {
  const { prop, propLocked } = req;

  const picks = db
    .prepare(
      `SELECT u.id AS user_id, u.username, a.updated_at AS avatar_v, pp.answer, pp.is_correct, pp.admin_overridden, pp.admin_edited_at
       FROM prop_picks pp JOIN users u ON u.id = pp.user_id
       LEFT JOIN user_avatars a ON a.user_id = u.id
       WHERE pp.prop_id = ?
       ORDER BY u.username ASC`
    )
    .all(req.params.id);

  // Same "Waiting on" / "No pick" list as GET /api/games/:id/picks.
  const waiting = db
    .prepare(
      `SELECT u.id AS user_id, u.username, a.updated_at AS avatar_v
       FROM users u LEFT JOIN user_avatars a ON a.user_id = u.id
       WHERE NOT EXISTS (SELECT 1 FROM prop_picks pp WHERE pp.user_id = u.id AND pp.prop_id = ?)
       ORDER BY u.username COLLATE NOCASE ASC`
    )
    .all(req.params.id);

  // The commissioner's reminder info: see GET /api/games/:id/picks.
  const commish = !!req.user.is_admin && !propLocked;
  res.json({
    picks: pickReactions.annotate('prop', prop.id, picks, req.user.id),
    waiting: commish ? push.annotateWaiting('prop', prop.id, waiting) : waiting,
    closed: propLocked,
    can_remind: commish && push.enabled,
  });
});

// POST /api/props/:id/picks/:userId/react  { emoji } - same as on a game.
router.post('/:id/picks/:userId/react', requireAuth, pickToSee, (req, res) => {
  try {
    const reactions = pickReactions.toggle('prop', req.prop.id, req.params.userId, req.user.id, (req.body || {}).emoji);
    // `preview`: the closed card's pill, so it can update straight away.
    res.json({ reactions, preview: pickReactions.previews('prop', [req.prop.id], req.user.id).get(req.prop.id) || null });
  } catch (err) {
    if (!err.status) throw err;
    res.status(err.status).json({ error: err.message });
  }
});

module.exports = router;
module.exports.isPropLocked = isPropLocked;
