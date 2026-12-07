const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/db');
const { requireAdmin } = require('../middleware/auth');
const { fetchScoreboard, fetchNcaabConferences, alignToSavedSides } = require('../services/espn');
const { syncAndGrade, gradeSpreadProps } = require('../services/grading');
const { isAltLine, isValidLine, spreadQuestion } = require('../services/spread');
const push = require('../services/push');

const router = express.Router();

// Point values are whole numbers from 1 to MAX_POINTS. Returns the parsed
// number, `fallback` when the value is missing, or null when it's invalid.
const MAX_POINTS = 100;
function parsePoints(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_POINTS ? n : null;
}
const POINTS_ERROR = `points must be a whole number from 1 to ${MAX_POINTS}`;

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
function gameRow(g) {
  return {
    espn_event_id: g.espn_event_id,
    league: g.league,
    season_year: g.season_year,
    week: g.week,
    start_time: g.start_time,
    home_team: g.home_team,
    home_team_abbr: g.home_team_abbr,
    home_team_logo: g.home_team_logo || null,
    away_team: g.away_team,
    away_team_abbr: g.away_team_abbr,
    away_team_logo: g.away_team_logo || null,
    home_score: g.home_score !== undefined ? g.home_score : null,
    away_score: g.away_score !== undefined ? g.away_score : null,
    status: g.status || 'scheduled',
    status_detail: g.status_detail || null,
    winner: g.winner || null,
    home_rank: g.home_rank || null,
    away_rank: g.away_rank || null,
    odds_summary: g.odds_summary || null,
    home_team_id: g.home_team_id || null,
    away_team_id: g.away_team_id || null,
  };
}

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

  const upsert = db.prepare(`
    INSERT INTO games (
      espn_event_id, league, season_year, week, start_time,
      home_team, home_team_abbr, home_team_logo,
      away_team, away_team_abbr, away_team_logo,
      home_score, away_score, status, status_detail, winner,
      home_rank, away_rank, odds_summary, home_team_id, away_team_id, points, included
    ) VALUES (@espn_event_id, @league, @season_year, @week, @start_time,
      @home_team, @home_team_abbr, @home_team_logo,
      @away_team, @away_team_abbr, @away_team_logo,
      @home_score, @away_score, @status, @status_detail, @winner,
      @home_rank, @away_rank, @odds_summary, @home_team_id, @away_team_id, @points, 1)
    ON CONFLICT(espn_event_id) DO UPDATE SET
      start_time = excluded.start_time,
      home_score = excluded.home_score,
      away_score = excluded.away_score,
      status = excluded.status,
      status_detail = excluded.status_detail,
      winner = excluded.winner,
      home_rank = excluded.home_rank,
      away_rank = excluded.away_rank,
      odds_summary = COALESCE(excluded.odds_summary, games.odds_summary),
      home_team_id = COALESCE(excluded.home_team_id, games.home_team_id),
      away_team_id = COALESCE(excluded.away_team_id, games.away_team_id),
      points = excluded.points,
      included = 1
  `);

  // A game already saved keeps its home/away sides (see alignToSavedSides).
  const savedSides = db.prepare('SELECT home_team_abbr, away_team_abbr FROM games WHERE espn_event_id = ?');
  const tx = db.transaction((list) => {
    for (const g of list) {
      const aligned = alignToSavedSides(g, savedSides.get(g.espn_event_id));
      upsert.run({ ...gameRow(aligned), points: parsePoints(g.points, 1) });
    }
  });
  tx(games);

  // Ping opted-in players that a slate is up, once per league/week (the
  // service dedupes, so re-saving the same week doesn't re-notify). Fire and
  // forget — a push hiccup must not fail the save.
  const slates = new Map();
  for (const g of games) {
    slates.set(`${g.league}|${g.season_year}|${g.week}`, {
      league: g.league,
      season_year: g.season_year,
      week: g.week,
      kind: 'games',
    });
  }
  for (const slate of slates.values()) {
    push.notifySlatePosted(slate).catch((err) => console.error('notifySlatePosted:', err.message));
  }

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

// A spread pick's game, saved to the games table if it isn't there yet
// (included = 0, so it doesn't join the regular slate — the score sync still
// keeps its score up to date). Returns the games row, or null.
const insertGameIfNew = db.prepare(`
  INSERT INTO games (
    espn_event_id, league, season_year, week, start_time,
    home_team, home_team_abbr, home_team_logo,
    away_team, away_team_abbr, away_team_logo,
    home_score, away_score, status, status_detail, winner,
    home_rank, away_rank, odds_summary, home_team_id, away_team_id, included
  ) VALUES (@espn_event_id, @league, @season_year, @week, @start_time,
    @home_team, @home_team_abbr, @home_team_logo,
    @away_team, @away_team_abbr, @away_team_logo,
    @home_score, @away_score, @status, @status_detail, @winner,
    @home_rank, @away_rank, @odds_summary, @home_team_id, @away_team_id, 0)
  ON CONFLICT(espn_event_id) DO UPDATE SET
    odds_summary = COALESCE(excluded.odds_summary, games.odds_summary)
`);
function spreadGame(game) {
  if (!game || !game.espn_event_id || !game.home_team_abbr || !game.away_team_abbr || !game.start_time) return null;
  insertGameIfNew.run(gameRow(game));
  return db.prepare('SELECT * FROM games WHERE espn_event_id = ?').get(game.espn_event_id);
}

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
  let { question } = req.body || {};
  if (!league || !week || !season_year || (!isSpread && (!question || !String(question).trim()))) {
    return res.status(400).json({ error: 'league, week, season_year, and question are required' });
  }
  const points = parsePoints(req.body.points, 1);
  if (points === null) return res.status(400).json({ error: POINTS_ERROR });

  let info;
  if (isSpread) {
    const homeLine = Number(req.body.home_line);
    if (!isValidLine(homeLine)) {
      return res.status(400).json({ error: 'The line must be a half point, like 3.5 or 7.5' });
    }
    const g = req.body.game || {};
    if (g.league !== league || Number(g.season_year) !== Number(season_year) || Number(g.week) !== Number(week)) {
      return res.status(400).json({ error: 'Pick a game from this league and week' });
    }
    const game = spreadGame(g);
    if (!game) return res.status(400).json({ error: 'Pick a game for the spread pick' });
    if (game.status !== 'scheduled' || new Date(game.start_time) <= new Date()) {
      return res.status(400).json({ error: 'That game has already started' });
    }
    // One spread pick per game. Without this a double-tapped Add button
    // posted the same spread twice.
    const dup = db
      .prepare("SELECT id FROM props WHERE kind = 'spread' AND game_id = ? AND included = 1")
      .get(game.id);
    if (dup) {
      return res.status(400).json({ error: 'That game already has a spread pick. Delete it first to use a different line.' });
    }
    const altLine = isAltLine(homeLine, game) ? 1 : 0;
    question = spreadQuestion(game, homeLine);
    info = db
      .prepare(
        `INSERT INTO props (league, season_year, week, question, locks_at, points, kind, game_id, home_line, alt_line)
         VALUES (?, ?, ?, ?, ?, ?, 'spread', ?, ?, ?)`
      )
      .run(league, season_year, week, question, game.start_time, points, game.id, homeLine, altLine);
  } else {
    info = db
      .prepare(
        'INSERT INTO props (league, season_year, week, question, locks_at, points) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(league, season_year, week, String(question).trim(), locks_at || null, points);
  }

  // First prop for this league/week? Let opted-in players know there's
  // something new to pick. notifySlatePosted dedupes on (league,week,'props'),
  // so later props that week stay quiet even if this count check races.
  const propCount = db
    .prepare('SELECT COUNT(*) AS c FROM props WHERE league = ? AND season_year = ? AND week = ? AND included = 1')
    .get(league, season_year, week).c;
  if (propCount === 1) {
    push
      .notifySlatePosted({ league, season_year, week, kind: 'props' })
      .catch((err) => console.error('notifySlatePosted:', err.message));
  }

  res.json({ ok: true, id: info.lastInsertRowid });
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

// GET /api/admin/users - list all players
router.get('/users', requireAdmin, (req, res) => {
  const users = db.prepare('SELECT id, username, is_admin, created_at FROM users ORDER BY username').all();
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
    return res.status(400).json({ error: 'Change your own PIN from the Account tab' });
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
    return res.status(400).json({ error: "You're already the admin" });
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

module.exports = router;
