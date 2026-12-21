// Standings maths shared by the Leaderboard (routes/leaderboard.js) and
// the weekly reports (services/reports.js).
const db = require('../db/db');

// A streak only counts (and gets a flame/snowflake) once it's this long.
const STREAK_MIN = 3;

// Timestamps come in two shapes: ESPN ISO strings ("2026-09-24T17:00Z") and
// SQLite datetime('now') text ("2026-09-24 17:00:00", UTC with no zone).
function toMs(t) {
  if (!t) return 0;
  const s = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t) ? `${t.replace(' ', 'T')}Z` : t;
  const ms = new Date(s).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

// Standings order: most points first, then most correct picks, then name —
// the same order as the SQL below (binary name compare, like SQLite's
// default collation). Each game/prop carries its own point value (default
// 1), and totals are always summed from the current values, so an admin
// changing a value re-scores everyone on the next load.
function rankUsers(users, stats) {
  const s = (id) => stats.get(id) || { points: 0, correct: 0 };
  return [...users].sort(
    (a, b) =>
      s(b.user_id).points - s(a.user_id).points ||
      s(b.user_id).correct - s(a.user_id).correct ||
      (a.username < b.username ? -1 : a.username > b.username ? 1 : 0)
  );
}

function tally(items) {
  const stats = new Map();
  for (const it of items) {
    const st = stats.get(it.user_id) || { points: 0, correct: 0 };
    if (it.is_correct === 1) {
      st.correct += 1;
      st.points += it.points;
    }
    stats.set(it.user_id, st);
  }
  return stats;
}

// leaderboard() - overall totals across everything graded so far
// leaderboard({ league: 'NFL' }) - filter to one league
// leaderboard({ league: 'NFL', week: 3, year: 2026 }) - a single week
// Combines regular game picks and yes/no prop picks into one point total
// (each correct answer earns that game's/prop's point value). Each row
// carries total_points plus correct/graded/total pick counts, and also:
//   avatar_v  - profile photo version (null = no photo)
//   streak    - { type: 'hot'|'cold', count } for 3+ straight right/wrong
//   movement  - places gained (+) or lost (-) since before the latest
//               graded week in each league; null when there's no prior week
//   by_week   - this season's points per week, lined up with `weeks`
// plus top-level `weeks` (see weeklyPoints) and weekly_winner: for one league,
// its most recently completed week; for Overall, the latest calendar week
// that's over, across every league (overallWeekWinner).
function leaderboard({ league, week, year } = {}) {

  const gameConditions = [];
  const gameParams = [];
  if (league) { gameConditions.push('g.league = ?'); gameParams.push(league); }
  if (week) { gameConditions.push('g.week = ?'); gameParams.push(week); }
  if (year) { gameConditions.push('g.season_year = ?'); gameParams.push(year); }
  const gameWhere = gameConditions.length ? `WHERE ${gameConditions.join(' AND ')}` : '';

  const propConditions = [];
  const propParams = [];
  if (league) { propConditions.push('pr.league = ?'); propParams.push(league); }
  if (week) { propConditions.push('pr.week = ?'); propParams.push(week); }
  if (year) { propConditions.push('pr.season_year = ?'); propParams.push(year); }
  const propWhere = propConditions.length ? `WHERE ${propConditions.join(' AND ')}` : '';

  const query = `
    SELECT
      u.id AS user_id,
      u.username,
      a.updated_at AS avatar_v,
      COALESCE(gp.points, 0) + COALESCE(pp.points, 0) AS total_points,
      COALESCE(gp.total, 0) + COALESCE(pp.total, 0) AS total_picks,
      COALESCE(gp.correct, 0) + COALESCE(pp.correct, 0) AS correct_picks,
      COALESCE(gp.graded, 0) + COALESCE(pp.graded, 0) AS graded_picks
    FROM users u
    LEFT JOIN user_avatars a ON a.user_id = u.id
    LEFT JOIN (
      SELECT p.user_id,
        COUNT(*) AS total,
        SUM(CASE WHEN p.is_correct = 1 THEN 1 ELSE 0 END) AS correct,
        SUM(CASE WHEN p.is_correct = 1 THEN g.points ELSE 0 END) AS points,
        SUM(CASE WHEN p.is_correct IS NOT NULL THEN 1 ELSE 0 END) AS graded
      FROM picks p JOIN games g ON g.id = p.game_id
      ${gameWhere}
      GROUP BY p.user_id
    ) gp ON gp.user_id = u.id
    LEFT JOIN (
      SELECT pp.user_id,
        COUNT(*) AS total,
        SUM(CASE WHEN pp.is_correct = 1 THEN 1 ELSE 0 END) AS correct,
        SUM(CASE WHEN pp.is_correct = 1 THEN pr.points ELSE 0 END) AS points,
        SUM(CASE WHEN pp.is_correct IS NOT NULL THEN 1 ELSE 0 END) AS graded
      FROM prop_picks pp JOIN props pr ON pr.id = pp.prop_id
      ${propWhere}
      GROUP BY pp.user_id
    ) pp ON pp.user_id = u.id
    ORDER BY total_points DESC, correct_picks DESC, u.username ASC
  `;

  const rows = db.prepare(query).all(...gameParams, ...propParams);

  // Every graded pick in scope, with the time it was decided: kickoff for a
  // game, lock time for a prop (or when it was written, if it never locked).
  const andGame = gameConditions.length ? `AND ${gameConditions.join(' AND ')}` : '';
  const andProp = propConditions.length ? `AND ${propConditions.join(' AND ')}` : '';
  const items = db
    .prepare(
      `SELECT p.user_id, p.is_correct, g.points, g.league, g.season_year, g.week, g.start_time AS t
       FROM picks p JOIN games g ON g.id = p.game_id
       WHERE p.is_correct IS NOT NULL ${andGame}
       UNION ALL
       SELECT pp.user_id, pp.is_correct, pr.points, pr.league, pr.season_year, pr.week, COALESCE(pr.locks_at, pr.created_at) AS t
       FROM prop_picks pp JOIN props pr ON pr.id = pp.prop_id
       WHERE pp.is_correct IS NOT NULL ${andProp}`
    )
    .all(...gameParams, ...propParams)
    .map((it) => ({ ...it, ms: toMs(it.t) }))
    .sort((a, b) => a.ms - b.ms);

  // --- Streaks: walk each player's graded picks from the newest back ---
  const byUser = new Map();
  for (const it of items) {
    if (!byUser.has(it.user_id)) byUser.set(it.user_id, []);
    byUser.get(it.user_id).push(it.is_correct);
  }
  const streakFor = (userId) => {
    const results = byUser.get(userId);
    if (!results || results.length === 0) return null;
    const last = results[results.length - 1];
    let count = 0;
    for (let i = results.length - 1; i >= 0 && results[i] === last; i -= 1) count += 1;
    if (count < STREAK_MIN) return null;
    return { type: last === 1 ? 'hot' : 'cold', count };
  };

  // --- Movement: standings now vs. before each league's latest graded week ---
  const weekKey = (it) => `${it.league}|${it.season_year}|${it.week}`;
  const latestByLeague = new Map();
  for (const it of items) {
    const cur = latestByLeague.get(it.league);
    if (!cur || it.season_year > cur.season_year || (it.season_year === cur.season_year && it.week > cur.week)) {
      latestByLeague.set(it.league, { season_year: it.season_year, week: it.week });
    }
  }
  const latestKeys = new Set(
    [...latestByLeague.entries()].map(([lg, w]) => `${lg}|${w.season_year}|${w.week}`)
  );
  const priorItems = items.filter((it) => !latestKeys.has(weekKey(it)));
  const movement = new Map();
  if (priorItems.length > 0) {
    // rows is already in standings order, so its index is the current rank.
    const nowRank = rows;
    const prevRank = rankUsers(rows, tally(priorItems));
    const prevPos = new Map(prevRank.map((u, i) => [u.user_id, i]));
    nowRank.forEach((u, i) => {
      if (u.graded_picks > 0) movement.set(u.user_id, prevPos.get(u.user_id) - i);
    });
  }

  const { weeks, byUser: pointsByWeek } = weeklyPoints(items, league);

  const leaderboard = rows.map((r) => ({
    ...r,
    streak: streakFor(r.user_id),
    movement: movement.has(r.user_id) ? movement.get(r.user_id) : null,
    by_week: pointsByWeek.get(r.user_id) || weeks.map(() => null),
  }));

  const weekly_winner = league || week ? weeklyWinner({ league, year }) : overallWeekWinner(items, weeks, rows);
  return { leaderboard, weeks, weekly_winner };
}

// Overall's weekly winner: whoever scored the most points, across every
// league, in the latest calendar week that's over (the same weeks as the
// "By week" view). Same tiebreak as the standings (more correct picks); a
// full tie shares it. `items` are the graded picks with their times (ms),
// `weeks` comes from weeklyPoints(), `rows` the players (names, photos).
function overallWeekWinner(items, weeks, rows) {
  const done = weeks.filter((w) => w.end <= Date.now());
  const w = done[done.length - 1];
  if (!w) return null;

  const scores = new Map();
  for (const it of items) {
    if (it.ms < w.start || it.ms >= w.end) continue;
    const s = scores.get(it.user_id) || { user_id: it.user_id, points: 0, correct: 0, graded: 0 };
    s.graded += 1;
    if (it.is_correct === 1) {
      s.correct += 1;
      s.points += it.points;
    }
    scores.set(it.user_id, s);
  }
  const ranked = [...scores.values()].sort((a, b) => b.points - a.points || b.correct - a.correct);
  if (!ranked.length || !ranked[0].points) return null;

  const top = ranked[0];
  const people = new Map(rows.map((r) => [r.user_id, r]));
  const winners = ranked.filter((s) => s.points === top.points && s.correct === top.correct);
  return {
    league: null,
    week: w.week,
    start: w.start,
    end: w.end,
    points: top.points,
    correct: top.correct,
    graded: top.graded,
    winners: winners.map(({ user_id }) => ({
      user_id,
      username: people.get(user_id) ? people.get(user_id).username : 'Someone',
      avatar_v: people.get(user_id) ? people.get(user_id).avatar_v : null,
    })),
  };
}

// Overall's weeks are calendar weeks, since the leagues' own week numbers
// don't line up (NFL week 15 can be NCAAB week 7). A calendar week runs from
// Tuesday 10:00 UTC (early Tuesday morning in US time) to the next, so a
// Monday night game stays with its weekend. WEEK_ORIGIN is any such Tuesday.
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_ORIGIN = Date.UTC(2026, 0, 6, 10);
const calendarWeek = (ms) => Math.floor((ms - WEEK_ORIGIN) / WEEK_MS);

// Points per player per week, for the leaderboard's "By week" view and each
// player's stats. Only the current season counts: each league's latest
// season_year among the graded picks. With a league, its own week numbers;
// for Overall, calendar weeks numbered from the one holding the earliest
// league's week 1. Returns weeks, oldest first: [{ week, season_year }]
// for a league, [{ week, start, end }] for Overall; and byUser: user_id ->
// points per week, lined up with weeks (null = no graded picks that week).
function weeklyPoints(items, league) {
  const season = new Map();
  for (const it of items) {
    if (!season.has(it.league) || it.season_year > season.get(it.league)) season.set(it.league, it.season_year);
  }
  const inSeason = items.filter((it) => it.season_year === season.get(it.league));
  if (inSeason.length === 0) return { weeks: [], byUser: new Map() };

  let weekOf;
  let base = 0;
  if (league) {
    weekOf = (it) => it.week;
  } else {
    let start = Infinity;
    for (const [lg, yr] of season) {
      const first = db
        .prepare('SELECT MIN(start_time) AS t FROM games WHERE league = ? AND season_year = ? AND week = 1')
        .get(lg, yr);
      let ms = first && first.t ? toMs(first.t) : 0;
      if (!ms) {
        // No week 1 on file: fall back to the league's first graded pick.
        for (const it of inSeason) if (it.league === lg && it.ms && (!ms || it.ms < ms)) ms = it.ms;
      }
      if (ms && ms < start) start = ms;
    }
    base = calendarWeek(start);
    weekOf = (it) => Math.max(1, calendarWeek(it.ms) - base + 1);
  }

  const nums = [...new Set(inSeason.map(weekOf))].sort((a, b) => a - b);
  // Overall weeks also carry when they start and end (ms), for the weekly
  // reports. Week 1 also holds anything from before it (see weekOf).
  const span = (week) => ({ start: WEEK_ORIGIN + (base + week - 1) * WEEK_MS, end: WEEK_ORIGIN + (base + week) * WEEK_MS });
  const weeks = nums.map((week) => (league ? { week, season_year: season.get(league) } : { week, ...span(week) }));
  const col = new Map(nums.map((n, i) => [n, i]));
  const byUser = new Map();
  for (const it of inSeason) {
    let pts = byUser.get(it.user_id);
    if (!pts) {
      pts = nums.map(() => null);
      byUser.set(it.user_id, pts);
    }
    const i = col.get(weekOf(it));
    pts[i] = (pts[i] || 0) + (it.is_correct === 1 ? it.points : 0);
  }
  return { weeks, byUser };
}

// The most recently completed week (every included game final) in scope,
// and whoever scored the most points in it — games plus props. Same
// tiebreak as the standings (more correct picks); a full tie shares it.
function weeklyWinner({ league, year }) {
  const cond = ['included = 1'];
  const params = [];
  if (league) { cond.push('league = ?'); params.push(league); }
  if (year) { cond.push('season_year = ?'); params.push(year); }
  const done = db
    .prepare(
      `SELECT league, season_year, week, MAX(start_time) AS last_start
       FROM games WHERE ${cond.join(' AND ')}
       GROUP BY league, season_year, week
       HAVING SUM(CASE WHEN status = 'final' THEN 0 ELSE 1 END) = 0`
    )
    .all(...params)
    .sort((a, b) => toMs(b.last_start) - toMs(a.last_start))[0];
  if (!done) return null;

  const scores = db
    .prepare(
      `SELECT u.id AS user_id, u.username, a.updated_at AS avatar_v,
         SUM(x.is_correct) AS correct, COUNT(*) AS graded,
         SUM(CASE WHEN x.is_correct = 1 THEN x.points ELSE 0 END) AS points
       FROM (
         SELECT p.user_id, p.is_correct, g.points FROM picks p JOIN games g ON g.id = p.game_id
         WHERE g.league = ? AND g.season_year = ? AND g.week = ? AND g.included = 1 AND p.is_correct IS NOT NULL
         UNION ALL
         SELECT pp.user_id, pp.is_correct, pr.points FROM prop_picks pp JOIN props pr ON pr.id = pp.prop_id
         WHERE pr.league = ? AND pr.season_year = ? AND pr.week = ? AND pr.included = 1 AND pp.is_correct IS NOT NULL
       ) x
       JOIN users u ON u.id = x.user_id
       LEFT JOIN user_avatars a ON a.user_id = u.id
       GROUP BY u.id
       ORDER BY points DESC, correct DESC, u.username ASC`
    )
    .all(done.league, done.season_year, done.week, done.league, done.season_year, done.week);
  if (scores.length === 0 || !scores[0].points) return null;

  const top = scores[0];
  const winners = scores.filter((s) => s.points === top.points && s.correct === top.correct);
  return {
    league: done.league,
    season_year: done.season_year,
    week: done.week,
    points: top.points,
    correct: top.correct,
    graded: winners[0].graded,
    winners: winners.map(({ user_id, username, avatar_v }) => ({ user_id, username, avatar_v })),
  };
}

module.exports = { leaderboard, toMs, rankUsers, tally, calendarWeek, WEEK_MS, WEEK_ORIGIN, STREAK_MIN };
