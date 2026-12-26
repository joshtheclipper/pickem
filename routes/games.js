const express = require('express');
const db = require('../db/db');
const { requireAuth } = require('../middleware/auth');
const push = require('../services/push');
const pickReactions = require('../services/pickReactions');
const { fetchCurrentWeek, fetchScoreboard, fetchTeamSchedule, fetchGameStats, fetchWeekNames, ncaabSeasonYearFor, alignToSavedSides } = require('../services/espn');

const router = express.Router();

// ESPN's "what week is it" answer barely changes within a day, but
// /current-week is on the render path of every Picks/Admin page load, so
// it's cached per league. Once a league has an answer, page loads get it
// straight away even when it's old; an old one is refreshed in the
// background for the next load (stale-while-revalidate). Only the very
// first lookup after a restart waits on ESPN, and the server warms the
// cache at startup so normally nobody does. A failed lookup is cached as
// null, but retried after a few minutes.
const espnWeekCache = new Map(); // league -> { at, week }
const espnWeekInFlight = new Map(); // league -> Promise<week>
const ESPN_WEEK_TTL_OK = 30 * 60 * 1000;
const ESPN_WEEK_TTL_ERR = 3 * 60 * 1000;

function refreshEspnCurrentWeek(league) {
  if (espnWeekInFlight.has(league)) return espnWeekInFlight.get(league);
  const p = (async () => {
    let week = null;
    try {
      const cur = await fetchCurrentWeek(league);
      week = cur && cur.week ? cur.week : null;
    } catch (err) {
      console.error(`current-week: ESPN lookup failed for ${league}:`, err.message);
    }
    // A failed refresh keeps the last good answer rather than wiping it.
    const prev = espnWeekCache.get(league);
    espnWeekCache.set(league, { at: Date.now(), week: week ?? (prev ? prev.week : null) });
    return espnWeekCache.get(league).week;
  })().finally(() => espnWeekInFlight.delete(league));
  espnWeekInFlight.set(league, p);
  return p;
}

async function getEspnCurrentWeek(league) {
  const hit = espnWeekCache.get(league);
  if (!hit) return refreshEspnCurrentWeek(league);
  const ttl = hit.week == null ? ESPN_WEEK_TTL_ERR : ESPN_WEEK_TTL_OK;
  if (Date.now() - hit.at >= ttl) refreshEspnCurrentWeek(league); // not awaited
  return hit.week;
}

// Warm the cache at startup so the first page load doesn't wait on ESPN.
for (const league of ['NFL', 'NCAAF', 'NCAAB']) refreshEspnCurrentWeek(league);

// An "island pick" (an easter egg, deliberately not in the release notes):
// exactly one player got it right and everyone else who picked it got it
// wrong. Everyone sees it. Of `ids`, a Map of id -> that player's username.
// table/col: picks + game_id, or prop_picks + prop_id.
function islands(table, col, ids) {
  if (!ids.length) return new Map();
  const rows = db
    .prepare(
      `SELECT x.${col} AS id, MAX(CASE WHEN x.is_correct = 1 THEN u.username END) AS who
       FROM ${table} x JOIN users u ON u.id = x.user_id
       WHERE x.${col} IN (${ids.map(() => '?').join(',')})
       GROUP BY x.${col}
       HAVING COUNT(*) >= 2 AND SUM(CASE WHEN x.is_correct = 1 THEN 1 ELSE 0 END) = 1
         AND SUM(CASE WHEN x.is_correct = 0 THEN 1 ELSE 0 END) = COUNT(*) - 1`
    )
    .all(...ids);
  return new Map(rows.map((r) => [r.id, r.who]));
}

// GET /api/games?league=NFL&week=1&year=2026
// Returns games for the week, plus the current user's pick on each (if any).
router.get('/', requireAuth, (req, res) => {
  // Live in-progress games change every couple minutes server-side; don't
  // let a proxy or the browser serve a stale cached copy of this poll.
  res.set('Cache-Control', 'no-store');
  const { league, week, year } = req.query;
  if (!league || !week || !year) {
    return res.status(400).json({ error: 'league, week, and year are required' });
  }

  const games = db
    .prepare(
      `SELECT * FROM games WHERE league = ? AND week = ? AND season_year = ? AND included = 1 ORDER BY start_time ASC`
    )
    .all(league, week, year);

  const picks = db
    .prepare(
      `SELECT game_id, pick, is_correct, locked_in, admin_overridden, admin_edited_at FROM picks WHERE user_id = ? AND game_id IN (${games.map(() => '?').join(',') || 'NULL'})`
    )
    .all(req.user.id, ...games.map((g) => g.id));

  const pickMap = Object.fromEntries(picks.map((p) => [p.game_id, p]));
  const island = islands('picks', 'game_id', games.filter((g) => g.status === 'final').map((g) => g.id));

  const now = new Date();
  const isLocked = (g) => new Date(g.start_time) <= now || g.status !== 'scheduled';
  const canSee = games.filter((g) => pickMap[g.id] && (isLocked(g) || pickMap[g.id].locked_in)); // as in pickToSee
  const reacted = pickReactions.previews('game', canSee.map((g) => g.id), req.user.id);
  const enriched = games.map((g) => ({
    ...g,
    locked: isLocked(g),
    my_pick: pickMap[g.id] ? pickMap[g.id].pick : null,
    my_pick_correct: pickMap[g.id] ? pickMap[g.id].is_correct : null,
    my_pick_locked: pickMap[g.id] ? !!pickMap[g.id].locked_in : false,
    my_pick_admin_overridden: pickMap[g.id] ? !!pickMap[g.id].admin_overridden : false,
    my_pick_admin_edited_at: pickMap[g.id] ? pickMap[g.id].admin_edited_at : null,
    island_username: island.get(g.id) || null,
    reactions: reacted.get(g.id) || null,
  }));

  res.json({ games: enriched });
});

// "Pick-to-see": a player only sees everyone else's picks on a game once
// they've made their own. Before kickoff that means locked in (so nobody
// can peek, then change); after kickoff any pick of theirs counts, since
// it can't change anymore. A player who never picked the game doesn't get
// to see it at all, even after it's played.
// Sets req.game and req.gameLocked for the routes behind it.
function pickToSee(req, res, next) {
  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  const gameLocked = game.status !== 'scheduled' || new Date(game.start_time) <= new Date();

  const myPick = db
    .prepare('SELECT locked_in FROM picks WHERE user_id = ? AND game_id = ?')
    .get(req.user.id, req.params.id);
  if (!myPick) {
    return res.status(403).json({
      error: gameLocked
        ? 'You didn\u2019t pick this game, so everyone else\u2019s picks stay hidden'
        : 'Make and lock in your pick on this game to see everyone else\u2019s picks',
      pick_to_see: true,
    });
  }
  if (!gameLocked && !myPick.locked_in) {
    return res.status(403).json({
      error: 'Lock in your pick on this game to see everyone else\u2019s picks',
      pick_to_see: true,
    });
  }
  req.game = game;
  req.gameLocked = gameLocked;
  next();
}

// GET /api/games/:id/picks - everyone's pick on a single game, each with its
// emoji reactions.
router.get('/:id/picks', requireAuth, pickToSee, (req, res) => {
  const { game, gameLocked } = req;

  const picks = db
    .prepare(
      `SELECT u.id AS user_id, u.username, a.updated_at AS avatar_v, p.pick, p.is_correct, p.admin_overridden, p.admin_edited_at
       FROM picks p JOIN users u ON u.id = p.user_id
       LEFT JOIN user_avatars a ON a.user_id = u.id
       WHERE p.game_id = ?
       ORDER BY u.username ASC`
    )
    .all(req.params.id);

  // Everyone with no pick on this game yet: "Waiting on" before kickoff,
  // "No pick" after (closed). Only names, never what anyone picked, so it
  // sits behind the same pick-to-see check as the list above.
  const waiting = db
    .prepare(
      `SELECT u.id AS user_id, u.username, a.updated_at AS avatar_v
       FROM users u LEFT JOIN user_avatars a ON a.user_id = u.id
       WHERE NOT EXISTS (SELECT 1 FROM picks p WHERE p.user_id = u.id AND p.game_id = ?)
       ORDER BY u.username COLLATE NOCASE ASC`
    )
    .all(req.params.id);

  // The commissioner can send anyone still waiting a reminder (see
  // POST /api/admin/remind), so they also learn who can get one.
  const commish = !!req.user.is_admin && !gameLocked;
  res.json({
    picks: pickReactions.annotate('game', game.id, picks, req.user.id),
    waiting: commish ? push.annotateWaiting('game', game.id, waiting) : waiting,
    closed: gameLocked,
    can_remind: commish && push.enabled,
  });
});

// POST /api/games/:id/picks/:userId/react  { emoji } - adds that reaction to
// the player's pick, or takes it back.
router.post('/:id/picks/:userId/react', requireAuth, pickToSee, (req, res) => {
  try {
    const reactions = pickReactions.toggle('game', req.game.id, req.params.userId, req.user.id, (req.body || {}).emoji);
    // `preview`: the closed card's pill, so it can update straight away.
    res.json({ reactions, preview: pickReactions.previews('game', [req.game.id], req.user.id).get(req.game.id) || null });
  } catch (err) {
    if (!err.status) throw err;
    res.status(err.status).json({ error: err.message });
  }
});

// Team schedules for the "View matchup" panel, cached per team the same
// way as espnWeekCache above. Scores only change on game days, so a few
// minutes of staleness is fine, and it keeps a whole league of players
// opening panels from turning into a whole league of ESPN requests.
const teamScheduleCache = new Map(); // `${league}:${teamId}:${year}` -> { at, data }
const TEAM_SCHEDULE_TTL_OK = 10 * 60 * 1000;
const TEAM_SCHEDULE_TTL_ERR = 3 * 60 * 1000;

async function getTeamSchedule(league, teamId, year) {
  const key = `${league}:${teamId}:${year}`;
  const hit = teamScheduleCache.get(key);
  if (hit) {
    const ttl = hit.data == null ? TEAM_SCHEDULE_TTL_ERR : TEAM_SCHEDULE_TTL_OK;
    if (Date.now() - hit.at < ttl) return hit.data;
  }
  let data = null;
  try {
    data = await fetchTeamSchedule(league, teamId, year);
  } catch (err) {
    console.error(`matchup: ESPN schedule lookup failed for ${key}:`, err.message);
  }
  teamScheduleCache.set(key, { at: Date.now(), data });
  return data;
}

// Games saved before home_team_id/away_team_id existed have neither. Look
// the event back up on its week's scoreboard once and store them.
async function ensureTeamIds(game) {
  if (game.home_team_id && game.away_team_id) return game;
  const events = await fetchScoreboard(game.league, game.week, game.season_year);
  const ev = alignToSavedSides(events.find((e) => e.espn_event_id === game.espn_event_id), game);
  if (!ev || !ev.home_team_id || !ev.away_team_id) return game;
  db.prepare('UPDATE games SET home_team_id = ?, away_team_id = ? WHERE id = ?').run(
    ev.home_team_id,
    ev.away_team_id,
    game.id
  );
  return { ...game, home_team_id: ev.home_team_id, away_team_id: ev.away_team_id };
}

// Only games played before this one kicked off count, so an old week's
// panel shows each team as it stood going into that game. The record is
// rebuilt from that list; ESPN's standing text is "as of today", so it's
// only passed along when nothing later has been cut off.
function teamAsOf(schedule, kickoff) {
  if (!schedule) return null;
  const games = schedule.games.filter((g) => new Date(g.date) < kickoff);
  const w = games.filter((g) => g.result === 'W').length;
  const l = games.filter((g) => g.result === 'L').length;
  const t = games.filter((g) => g.result === 'T').length;
  return {
    record: t ? `${w}-${l}-${t}` : `${w}-${l}`,
    standing: games.length === schedule.games.length ? schedule.standing : null,
    games,
  };
}

// GET /api/games/:id/matchup - both teams' records and completed games so
// far this season, for the "View matchup" panel on each game card.
router.get('/:id/matchup', requireAuth, async (req, res) => {
  let game = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });

  try {
    game = await ensureTeamIds(game);
  } catch (err) {
    console.error(`matchup: team id backfill failed for game ${game.id}:`, err.message);
  }
  if (!game.home_team_id || !game.away_team_id) {
    return res.status(502).json({ error: 'Couldn’t load team records from ESPN. Try again in a few minutes.' });
  }

  const [awaySched, homeSched] = await Promise.all([
    getTeamSchedule(game.league, game.away_team_id, game.season_year),
    getTeamSchedule(game.league, game.home_team_id, game.season_year),
  ]);
  if (!awaySched || !homeSched) {
    return res.status(502).json({ error: 'Couldn’t load team records from ESPN. Try again in a few minutes.' });
  }

  const kickoff = new Date(game.start_time);
  res.json({ away: teamAsOf(awaySched, kickoff), home: teamAsOf(homeSched, kickoff) });
});

// What's on in one league's week, for choosing which tab the Picks page
// opens on (public/js/open-at.js): how many games are on now, the next
// kickoff, and the latest kickoff already played. Covers every game with a
// card there: straight-up games, and games with a spread pick. A game past
// its kickoff that ESPN hasn't started yet counts as on for 6 hours, so a
// postponed one doesn't count forever.
const slateStmt = db.prepare(
  `SELECT status, start_time FROM games g
   WHERE league = ? AND season_year = ? AND week = ?
     AND (included = 1 OR EXISTS (
       SELECT 1 FROM props p WHERE p.game_id = g.id AND p.kind = 'spread' AND p.included = 1))
   ORDER BY start_time ASC`
);
const LATE_START_MS = 6 * 60 * 60 * 1000;
function slateSummary(league, year, week, now) {
  const out = { live: 0, next: null, last: null };
  for (const g of slateStmt.all(league, year, week)) {
    const since = now - new Date(g.start_time).getTime();
    if (g.status === 'in_progress' || (g.status === 'scheduled' && since >= 0 && since < LATE_START_MS)) out.live += 1;
    else if (g.status === 'final') out.last = g.start_time;
    else if (since < 0 && !out.next) out.next = g.start_time;
  }
  return out;
}

// In-game stats, cached per game. Fetched only while someone has a panel
// open, and shared: everyone watching a game costs ESPN one request per
// ~25s. A failed lookup keeps the last good copy.
const gameStatsCache = new Map(); // game id -> { at, ttl, data, ok }
const gameStatsInFlight = new Map(); // game id -> Promise<entry>
const GAME_STATS_TTL_LIVE = 25 * 1000; // just under the page's 30s poll
const GAME_STATS_TTL_FINAL = 6 * 60 * 60 * 1000;
const GAME_STATS_TTL_ERR = 30 * 1000;
const GAME_STATS_MAX = 100; // games kept; the oldest goes first

function getGameStats(game) {
  const hit = gameStatsCache.get(game.id);
  if (hit && Date.now() - hit.at < hit.ttl) return Promise.resolve(hit);
  if (gameStatsInFlight.has(game.id)) return gameStatsInFlight.get(game.id);
  const p = (async () => {
    let entry;
    try {
      const data = await fetchGameStats(game);
      entry = { ok: true, data, ttl: data && data.state === 'post' ? GAME_STATS_TTL_FINAL : GAME_STATS_TTL_LIVE };
    } catch (err) {
      console.error(`game stats: ESPN lookup failed for game ${game.id}:`, err.message);
      entry = { ok: !!(hit && hit.ok), data: hit ? hit.data : null, ttl: GAME_STATS_TTL_ERR };
    }
    entry.at = Date.now();
    gameStatsCache.delete(game.id); // re-added at the end, so the Map stays oldest first
    gameStatsCache.set(game.id, entry);
    if (gameStatsCache.size > GAME_STATS_MAX) gameStatsCache.delete(gameStatsCache.keys().next().value);
    return entry;
  })().finally(() => gameStatsInFlight.delete(game.id));
  gameStatsInFlight.set(game.id, p);
  return p;
}

// GET /api/games/:id/stats - team stats, scoring, chance to win and top
// players once a game has started. Nothing here depends on anyone's picks,
// so there's no pick-to-see check.
router.get('/:id/stats', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (game.status === 'scheduled') return res.json({ available: false });
  const { ok, data } = await getGameStats(game);
  if (!ok) return res.status(502).json({ error: 'Couldn\u2019t load the game stats from ESPN. Try again in a minute.' });
  res.json(data ? { available: true, ...data } : { available: false });
});

// GET /api/games/current-week?year=2026
// Best guess at the "active" week for each league. The primary source is
// ESPN's own live schedule (services/espn.fetchCurrentWeek) — the real
// slate, not whatever games our admin happens to have entered — so the
// Picks page lands on the right week even before the admin has built it.
// If ESPN can't be reached (or it's the off-/pre-season), we fall back to
// deriving the week from the games the admin *has* entered, and finally the
// client falls back to its own date estimate.
//
// Two answers, because players and the admin want different things once a
// week wraps up:
//   weeks       - for the Picks page. The current week per ESPN; on the
//                 fallback path, the earliest entered week whose last
//                 kickoff is still ahead of us (plus a ~6h grace so a week
//                 in progress doesn't jump forward mid-slate).
//   admin_weeks - for the admin panel. Same current week, but once every
//                 entered week is already over it rolls to the week *after*
//                 the last one — the next slate to build — instead of
//                 parking on a finished week.
// Both null for a league we can't place at all; the client then falls back
// to its date estimate. `year` is the football season year; NCAAB works out
// its own (a basketball season runs Nov-Mar and is labeled by its start
// year), and every league's year comes back in `years`.
//
// week_names carries ESPN's names for the football postseason weeks of
// that year ({ NFL: { 19: { name: 'Wild Card', dates: null } }, ... }), so
// the pages can say "Wild Card" or "Bowls (Dec 13–20)" instead of "Week 19".
// Read from ESPN's calendar, which is cached and warmed at startup.
//
// slate says what's on in each league's `weeks` week (see slateSummary).
router.get('/current-week', requireAuth, async (req, res) => {
  const footballYear = Number(req.query.year) || new Date().getFullYear();
  const GRACE_MS = 6 * 60 * 60 * 1000;
  const now = Date.now();
  const weeks = {};
  const admin_weeks = {};
  const years = {};

  const leagues = ['NFL', 'NCAAF', 'NCAAB'];
  // Both ESPN lookups (cached, but the first hit after a restart is a real
  // request) run up front in parallel — this endpoint is on the Picks-page
  // render path.
  const [espnWeeks, week_names] = await Promise.all([
    Promise.all(leagues.map(async (lg) => [lg, await getEspnCurrentWeek(lg)])).then(Object.fromEntries),
    Promise.all(['NFL', 'NCAAF'].map(async (lg) => [lg, await fetchWeekNames(lg, footballYear)])).then(Object.fromEntries),
  ]);

  for (const league of leagues) {
    const year = league === 'NCAAB' ? ncaabSeasonYearFor() : footballYear;
    years[league] = year;
    const rows = db
      .prepare(
        `SELECT week, MAX(start_time) AS last_start
         FROM games
         WHERE league = ? AND season_year = ? AND included = 1
         GROUP BY week ORDER BY week ASC`
      )
      .all(league, year);

    const lastStart = (r) => new Date(r.last_start).getTime();
    const espnWeek = espnWeeks[league];

    if (espnWeek) {
      weeks[league] = espnWeek;
      // Admin panel: if the whole entered slate is already in the past and
      // ESPN hasn't moved past it yet, point at the next week to build.
      const lastEntered = rows.length ? rows[rows.length - 1].week : 0;
      const allEnteredDone =
        rows.length > 0 && rows.every((r) => lastStart(r) + GRACE_MS <= now);
      admin_weeks[league] =
        allEnteredDone && espnWeek <= lastEntered ? lastEntered + 1 : espnWeek;
      continue;
    }

    // ---- Fallback: derive from the slate the admin has entered ----
    if (rows.length === 0) {
      weeks[league] = null;
      admin_weeks[league] = null;
      continue;
    }

    const active = rows.find((r) => lastStart(r) + GRACE_MS > now);
    weeks[league] = active ? active.week : rows[rows.length - 1].week;
    admin_weeks[league] = active ? active.week : rows[rows.length - 1].week + 1;
  }

  const slate = Object.fromEntries(
    leagues.map((lg) => [lg, weeks[lg] ? slateSummary(lg, years[lg], weeks[lg], now) : null])
  );
  res.json({ weeks, admin_weeks, years, week_names, slate });
});

// GET /api/games/weeks - distinct league/week/year combos available, for nav
router.get('/weeks', requireAuth, (req, res) => {
  const weeks = db
    .prepare(
      `SELECT DISTINCT league, week, season_year FROM games WHERE included = 1 ORDER BY season_year DESC, week ASC`
    )
    .all();
  res.json({ weeks });
});

module.exports = router;
module.exports.islands = islands;
