// Writing a week's slate: the games players pick straight up, spread picks
// and yes/no props. Shared by the admin's own saves (routes/admin.js) and
// the auto-slate (services/autoSlate.js), so both go through the same
// checks and send the same "new slate" notifications.
const db = require('../db/db');
const { alignToSavedSides } = require('./espn');
const { isAltLine, isValidLine, spreadQuestion } = require('./spread');
const push = require('./push');

// Point values are whole numbers from 1 to MAX_POINTS. Returns the parsed
// number, `fallback` when the value is missing, or null when it's invalid.
const MAX_POINTS = 100;
function parsePoints(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_POINTS ? n : null;
}
const POINTS_ERROR = `points must be a whole number from 1 to ${MAX_POINTS}`;

// A refusal meant for the admin to read ("That game has already started").
class SlateError extends Error {}

// The games-table columns of an ESPN event (services/espn normalizeEvent).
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

const upsertGame = db.prepare(`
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
const savedSides = db.prepare('SELECT home_team_abbr, away_team_abbr FROM games WHERE espn_event_id = ?');

// Saves ESPN events as straight picks in the slate, each with its `points`
// (already checked with parsePoints), then pings opted-in players that a
// slate is up, once per league/week (the push service dedupes, so re-saving
// the same week doesn't re-notify).
function saveGames(games) {
  db.transaction((list) => {
    for (const g of list) {
      // A game already saved keeps its home/away sides (see alignToSavedSides).
      const aligned = alignToSavedSides(g, savedSides.get(g.espn_event_id));
      upsertGame.run({ ...gameRow(aligned), points: g.points });
    }
  })(games);

  const slates = new Map();
  for (const g of games) {
    slates.set(`${g.league}|${g.season_year}|${g.week}`, {
      league: g.league,
      season_year: g.season_year,
      week: g.week,
      kind: 'games',
    });
  }
  // Fire and forget: a push hiccup must not fail the save.
  for (const slate of slates.values()) {
    push.notifySlatePosted(slate).catch((err) => console.error('notifySlatePosted:', err.message));
  }
  return games.length;
}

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

// First prop for this league/week? Let opted-in players know there's
// something new to pick. notifySlatePosted dedupes on (league,week,'props'),
// so later props that week stay quiet even if this count check races.
function notifyIfFirstProp(league, season_year, week) {
  const propCount = db
    .prepare('SELECT COUNT(*) AS c FROM props WHERE league = ? AND season_year = ? AND week = ? AND included = 1')
    .get(league, season_year, week).c;
  if (propCount === 1) {
    push
      .notifySlatePosted({ league, season_year, week, kind: 'props' })
      .catch((err) => console.error('notifySlatePosted:', err.message));
  }
}

// A spread pick on one game: `game` is the ESPN event, home_line the home
// team's half-point line. A line that differs from ESPN's is flagged as an
// alt line (re-checked on every score sync as ESPN's line moves). The pick
// locks at the game's kickoff. One spread pick per game. Throws SlateError.
function addSpreadPick({ league, week, season_year, game: g, home_line, points }) {
  const homeLine = Number(home_line);
  if (!isValidLine(homeLine)) throw new SlateError('The line must be a half point, like 3.5 or 7.5');
  g = g || {};
  if (g.league !== league || Number(g.season_year) !== Number(season_year) || Number(g.week) !== Number(week)) {
    throw new SlateError('Pick a game from this league and week');
  }
  const game = spreadGame(g);
  if (!game) throw new SlateError('Pick a game for the spread pick');
  if (game.status !== 'scheduled' || new Date(game.start_time) <= new Date()) {
    throw new SlateError('That game has already started');
  }
  // One spread pick per game. Without this a double-tapped Add button
  // posted the same spread twice.
  const dup = db.prepare("SELECT id FROM props WHERE kind = 'spread' AND game_id = ? AND included = 1").get(game.id);
  if (dup) throw new SlateError('That game already has a spread pick. Delete it first to use a different line.');
  const altLine = isAltLine(homeLine, game) ? 1 : 0;
  const info = db
    .prepare(
      `INSERT INTO props (league, season_year, week, question, locks_at, points, kind, game_id, home_line, alt_line)
       VALUES (?, ?, ?, ?, ?, ?, 'spread', ?, ?, ?)`
    )
    .run(league, season_year, week, spreadQuestion(game, homeLine), game.start_time, points, game.id, homeLine, altLine);
  notifyIfFirstProp(league, season_year, week);
  return info.lastInsertRowid;
}

// A free-text yes/no prop. locks_at null keeps it open until it's graded.
function addProp({ league, week, season_year, question, locks_at, points }) {
  const q = String(question || '').trim();
  if (!q) throw new SlateError('The prop needs a question');
  const info = db
    .prepare('INSERT INTO props (league, season_year, week, question, locks_at, points) VALUES (?, ?, ?, ?, ?, ?)')
    .run(league, season_year, week, q, locks_at || null, points);
  notifyIfFirstProp(league, season_year, week);
  return info.lastInsertRowid;
}

module.exports = { MAX_POINTS, parsePoints, POINTS_ERROR, SlateError, gameRow, saveGames, addSpreadPick, addProp };
