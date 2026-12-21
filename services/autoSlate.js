// Auto-slate and Quick-slate: picking a week's slate from ESPN by the
// admin's slate rules (set per league on the admin page's Auto-slate
// screen; DEFAULTS lists them).
//
// Quick-slate (quickPlan) picks this week's games when an admin taps it and
// saves nothing: the Slate screen checks them in its normal list and the
// admin saves as usual.
//
// Auto-slate does the same on a weekly schedule. tick (every minute, from
// server.js) builds each enabled league at its build time into an
// auto_slate_runs row. "Post automatically" approves it and tick posts it at
// the post time, through services/slate.js like any admin save. "Wait for
// me" leaves it as a draft: the Slate screen fills itself in from it the
// next time an admin opens that week, and they post it there.
const db = require('../db/db');
const { fetchCurrentWeek, fetchScoreboard, weekText } = require('./espn');
const { homeLineFromOdds, isValidLine } = require('./spread');
const { parsePoints, MAX_POINTS, SlateError, saveGames, addSpreadPick, addProp } = require('./slate');
const push = require('./push');

const LEAGUES = ['NFL', 'NCAAF', 'NCAAB'];
const DAY_MS = 24 * 60 * 60 * 1000;
const TZ = 'America/New_York';
// A scheduled build that's this late (the server was down at the time)
// still runs; any later and it waits for next week's.
const BUILD_GRACE_MS = 12 * 60 * 60 * 1000;

// Every setting, with what a league starts with.
const DEFAULTS = {
  enabled: false,
  // Straight-up picks: how many, and how many of them should be close games
  // (a spread of close_spread points or fewer).
  games: 10,
  close_games: 3,
  close_spread: 3,
  // College only: 'any' game, only games with at least 'one' ranked team, or
  // only games where 'both' teams are ranked.
  ranked: 'any',
  // Fill the open spots with ranked matchups before closer games.
  prefer_ranked: true,
  // NCAAB: only these ESPN conference ids (empty = every conference).
  conferences: [],
  // Team abbreviations: always in the slate when they play / never in it.
  include_teams: [],
  exclude_teams: [],
  // Spread picks: how many, on which games ('slate' = games already in the
  // slate, 'other' = games that aren't, 'any'), and which ones ('biggest'
  // spreads, where the straight pick is too easy, or 'closest').
  spreads: 2,
  spread_games: 'slate',
  spread_pick: 'biggest',
  // A whole-number ESPN line needs a half point (a spread pick can't push):
  // 'up' gives the favorite more to cover (-3 becomes -3.5), 'down' less
  // (-3 becomes -2.5), 'skip' leaves that game out.
  whole_lines: 'up',
  // What each pick is worth. A straight pick gets the highest that applies:
  // `game` for any, `close` for a close game, `ranked` when both teams are
  // ranked.
  points: { game: 1, close: 1, ranked: 1, spread: 1 },
  // Yes/no props to post every week, locking at the slate's first kickoff.
  props: [],
  // 'auto': it posts by itself at the post time.
  // 'manual' ("Wait for me"): it fills the Slate screen for an admin to post.
  approval: 'manual',
  // When it builds and when it posts, Eastern time. day: 0 = Sunday.
  build: { day: 2, time: '09:00' },
  post: { day: 2, time: '12:00' },
  // Push a notification to admins when it builds.
  notify_admins: true,
};
const LEAGUE_DEFAULTS = {
  NFL: { games: 12, ranked: 'any', prefer_ranked: false },
  NCAAF: { build: { day: 1, time: '09:00' }, post: { day: 1, time: '12:00' } },
  NCAAB: { games: 8, ranked: 'one', build: { day: 1, time: '09:00' }, post: { day: 1, time: '12:00' } },
};
const defaultsFor = (league) => ({ ...DEFAULTS, ...LEAGUE_DEFAULTS[league] });

// ---------- Settings ----------

function int(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new SlateError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}
function oneOf(v, options, name) {
  if (!options.includes(v)) throw new SlateError(`${name} must be one of: ${options.join(', ')}`);
  return v;
}
function points(v, name) {
  const n = parsePoints(v, 1);
  if (n === null) throw new SlateError(`${name} points must be a whole number from 1 to ${MAX_POINTS}`);
  return n;
}
function slot(v, name) {
  const day = int(v && v.day, 0, 6, `${name} day`);
  const time = String((v && v.time) || '');
  const m = time.match(/^(\d\d):(\d\d)$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new SlateError(`${name} time must look like 09:00`);
  return { day, time };
}
function teams(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((t) => String(t).trim().toUpperCase()).filter(Boolean))].slice(0, 60);
}

// The admin's settings, checked and filled in; throws SlateError naming the
// first bad field.
function normalizeConfig(league, input) {
  const c = { ...defaultsFor(league), ...(input || {}) };
  const out = {
    enabled: !!c.enabled,
    games: int(c.games, 0, 60, 'Games'),
    close_games: 0,
    close_spread: Number(c.close_spread),
    ranked: oneOf(c.ranked, ['any', 'one', 'both'], 'Ranked'),
    prefer_ranked: !!c.prefer_ranked,
    conferences: Array.isArray(c.conferences) ? [...new Set(c.conferences.map(String))].slice(0, 40) : [],
    include_teams: teams(c.include_teams),
    exclude_teams: teams(c.exclude_teams),
    spreads: int(c.spreads, 0, 30, 'Spread picks'),
    spread_games: oneOf(c.spread_games, ['slate', 'other', 'any'], 'Spread games'),
    spread_pick: oneOf(c.spread_pick, ['biggest', 'closest'], 'Spread pick'),
    whole_lines: oneOf(c.whole_lines, ['up', 'down', 'skip'], 'Whole-number lines'),
    points: {
      game: points(c.points && c.points.game, 'Game'),
      close: points(c.points && c.points.close, 'Close game'),
      ranked: points(c.points && c.points.ranked, 'Ranked matchup'),
      spread: points(c.points && c.points.spread, 'Spread pick'),
    },
    props: [],
    approval: oneOf(c.approval, ['manual', 'auto'], 'Approval'),
    build: slot(c.build, 'Build'),
    post: slot(c.post, 'Post'),
    notify_admins: !!c.notify_admins,
  };
  out.close_games = int(c.close_games, 0, out.games, 'Close games');
  if (!Number.isFinite(out.close_spread) || out.close_spread < 0.5 || out.close_spread > 30) {
    throw new SlateError('A close game must be a spread from 0.5 to 30 points');
  }
  if (out.spread_games === 'slate' && out.spreads > out.games) {
    throw new SlateError('Spread picks on slate games can’t be more than the number of games');
  }
  if (Array.isArray(c.props)) {
    if (c.props.length > 10) throw new SlateError('Up to 10 weekly props');
    out.props = c.props.map((p, i) => {
      const question = String((p && p.question) || '').trim();
      if (!question) throw new SlateError(`Weekly prop ${i + 1} needs a question`);
      if (question.length > 200) throw new SlateError(`Weekly prop ${i + 1} is too long`);
      return { question, points: points(p.points, `Weekly prop ${i + 1}`) };
    });
  }
  if (league === 'NFL') {
    out.ranked = 'any';
    out.conferences = [];
  }
  return out;
}

function getSettings(league) {
  const row = db.prepare('SELECT config, last_build_slot FROM auto_slate_settings WHERE league = ?').get(league);
  let config = defaultsFor(league);
  if (row) {
    try {
      config = normalizeConfig(league, JSON.parse(row.config));
    } catch (err) {
      console.error(`auto-slate: bad saved settings for ${league}:`, err.message);
    }
  }
  return { config, last_build_slot: row ? row.last_build_slot : null };
}

// Saving marks the latest build time as done, so changing the schedule (or
// turning it on) never builds straight away for a time that's just passed;
// "Build now" is for that.
function saveSettings(league, input) {
  const config = normalizeConfig(league, input);
  const done = new Date(lastSlot(config.build, Date.now())).toISOString();
  db.prepare(
    `INSERT INTO auto_slate_settings (league, config, last_build_slot) VALUES (?, ?, ?)
     ON CONFLICT(league) DO UPDATE SET config = excluded.config, last_build_slot = excluded.last_build_slot, updated_at = datetime('now')`
  ).run(league, JSON.stringify(config), done);
  return config;
}

// ---------- Eastern-time schedule ----------

const etFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', weekday: 'short',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
});
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function etParts(ms) {
  const p = Object.fromEntries(etFormat.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, weekday: WEEKDAYS.indexOf(p.weekday) };
}
// The instant it's that wall-clock time in Eastern (day may run past the
// month's ends; Date.UTC rolls it over).
function etToMs(year, month, day, hour, minute) {
  const want = Date.UTC(year, month - 1, day, hour, minute);
  let ms = want;
  for (let i = 0; i < 3; i += 1) {
    const p = etParts(ms);
    const got = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    if (got === want) break;
    ms += want - got;
  }
  return ms;
}
// The latest time at or before nowMs that it was slot.day at slot.time Eastern.
function lastSlot(s, nowMs) {
  const p = etParts(nowMs);
  const [hh, mm] = s.time.split(':').map(Number);
  const back = (p.weekday - s.day + 7) % 7;
  let ms = etToMs(p.year, p.month, p.day - back, hh, mm);
  if (ms > nowMs) ms = etToMs(p.year, p.month, p.day - back - 7, hh, mm);
  return ms;
}
// The first time at or after fromMs that it's slot.day at slot.time Eastern.
function nextSlot(s, fromMs) {
  const last = lastSlot(s, fromMs);
  return last === fromMs ? last : lastSlot(s, fromMs + 7 * DAY_MS);
}

// ---------- Picking the games ----------

const abs = (n) => Math.abs(n);
// The fields the slate needs from an ESPN event, plus what the picker
// worked out about it.
function annotate(ev) {
  const line = homeLineFromOdds(ev.odds_summary, ev.home_team_abbr, ev.away_team_abbr);
  return {
    espn_event_id: ev.espn_event_id, league: ev.league, season_year: ev.season_year, week: ev.week,
    start_time: ev.start_time, status: ev.status,
    home_team: ev.home_team, home_team_abbr: ev.home_team_abbr, home_team_logo: ev.home_team_logo || null, home_team_id: ev.home_team_id || null,
    away_team: ev.away_team, away_team_abbr: ev.away_team_abbr, away_team_logo: ev.away_team_logo || null, away_team_id: ev.away_team_id || null,
    home_rank: ev.home_rank || null, away_rank: ev.away_rank || null,
    home_conf_id: ev.home_conf_id || null, away_conf_id: ev.away_conf_id || null,
    odds_summary: ev.odds_summary || null,
    line,
    ranked: (ev.home_rank ? 1 : 0) + (ev.away_rank ? 1 : 0),
  };
}

// Half-point version of an ESPN home line, by the whole_lines setting; null
// to leave the game out. 0 (a pick'em) has no favorite to move, so it's out.
function halfLine(line, mode) {
  if (line == null || line === 0) return null;
  if (isValidLine(line)) return line;
  if (!Number.isInteger(line)) return isValidLine(Math.round(line * 2) / 2) ? Math.round(line * 2) / 2 : null;
  if (mode === 'skip') return null;
  const away = line < 0 ? -1 : 1; // away from zero = the favorite gives more
  const n = mode === 'up' ? line + 0.5 * away : line - 0.5 * away;
  return isValidLine(n) ? n : null;
}

// Builds the plan for one week from its ESPN events. Pure: `afterMs` is the
// earliest kickoff allowed (games starting before the slate posts can't be
// in it). Returns { plan }: { games: [{ event, straight, spread }], props }.
function pickGames(config, league, events, afterMs) {
  const college = league !== 'NFL';
  const has = (list, ev) => list.includes(ev.home_team_abbr) || list.includes(ev.away_team_abbr);
  const all = events
    .filter((ev) => ev.status === 'scheduled' && new Date(ev.start_time).getTime() > afterMs)
    .filter((ev) => ev.home_team_abbr && ev.away_team_abbr && ev.home_team !== 'TBD' && ev.away_team !== 'TBD')
    .map(annotate)
    .filter((ev) => !has(config.exclude_teams, ev));
  const forced = (ev) => has(config.include_teams, ev);
  const eligible = all.filter((ev) => {
    if (forced(ev)) return true;
    if (college && config.ranked === 'one' && ev.ranked < 1) return false;
    if (college && config.ranked === 'both' && ev.ranked < 2) return false;
    if (league === 'NCAAB' && config.conferences.length
      && !config.conferences.includes(String(ev.home_conf_id)) && !config.conferences.includes(String(ev.away_conf_id))) return false;
    return true;
  });

  const isClose = (ev) => ev.line != null && abs(ev.line) <= config.close_spread;
  const t = (ev) => new Date(ev.start_time).getTime();
  // Best first: ranked matchups (if preferred), then games with a line,
  // closest spread first, then earliest kickoff.
  const better = (a, b) =>
    (config.prefer_ranked ? b.ranked - a.ranked : 0) ||
    (a.line == null) - (b.line == null) ||
    (a.line == null ? 0 : abs(a.line) - abs(b.line)) ||
    t(a) - t(b) ||
    String(a.espn_event_id).localeCompare(String(b.espn_event_id));

  const chosen = [];
  const taken = new Set();
  const take = (ev, why) => {
    chosen.push({ ev, why });
    taken.add(ev.espn_event_id);
  };
  const free = (ev) => !taken.has(ev.espn_event_id);

  // 1. Teams the admin always wants, 2. the close games, 3. the best of the rest.
  eligible.filter(forced).sort(better).slice(0, config.games).forEach((ev) => take(ev, 'team'));
  const closeNeeded = config.close_games - chosen.filter((c) => isClose(c.ev)).length;
  eligible.filter((ev) => free(ev) && isClose(ev)).sort(better)
    .slice(0, Math.max(0, Math.min(closeNeeded, config.games - chosen.length)))
    .forEach((ev) => take(ev, 'close'));
  eligible.filter(free).sort(better).slice(0, Math.max(0, config.games - chosen.length)).forEach((ev) => take(ev, 'best'));

  const straightPoints = (ev) =>
    Math.max(config.points.game, isClose(ev) ? config.points.close : 0, ev.ranked === 2 ? config.points.ranked : 0);
  const byId = new Map();
  for (const { ev } of chosen) {
    byId.set(ev.espn_event_id, { event: ev, straight: { points: straightPoints(ev) }, spread: null });
  }

  // Spread picks.
  const pool = config.spread_games === 'slate' ? chosen.map((c) => c.ev)
    : config.spread_games === 'other' ? eligible.filter(free)
    : eligible;
  const order = [...pool].sort((a, b) =>
    (a.line == null) - (b.line == null) ||
    (config.spread_pick === 'biggest' ? abs(b.line || 0) - abs(a.line || 0) : abs(a.line || 0) - abs(b.line || 0)) ||
    t(a) - t(b));
  let spreads = 0;
  for (const ev of order) {
    if (spreads >= config.spreads) break;
    const home_line = halfLine(ev.line, config.whole_lines);
    if (home_line == null) continue;
    const entry = byId.get(ev.espn_event_id) || { event: ev, straight: null, spread: null };
    entry.spread = { home_line, points: config.points.spread };
    byId.set(ev.espn_event_id, entry);
    spreads += 1;
  }

  const games = [...byId.values()].sort((a, b) => t(a.event) - t(b.event));
  return { plan: { games, props: config.props.map((p) => ({ ...p })) } };
}

// ---------- Runs ----------

function readRun(row) {
  if (!row) return null;
  return { ...row, plan: row.plan ? JSON.parse(row.plan) : null };
}
const getRun = (id) => readRun(db.prepare('SELECT * FROM auto_slate_runs WHERE id = ?').get(id));
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function recentRuns(limit = 30) {
  return db
    .prepare('SELECT id, league, season_year, week, status, post_at, plan, note, created_at, posted_at FROM auto_slate_runs ORDER BY id DESC LIMIT ?')
    .all(limit)
    .map((r) => {
      const plan = r.plan ? JSON.parse(r.plan) : null;
      return {
        ...r,
        plan: undefined,
        counts: plan ? {
          straight: plan.games.filter((g) => g.straight).length,
          spread: plan.games.filter((g) => g.spread).length,
          props: plan.props.length,
        } : null,
      };
    });
}

function insertRun(r) {
  const info = db
    .prepare(
      `INSERT INTO auto_slate_runs (league, season_year, week, status, post_at, plan, note)
       VALUES (@league, @season_year, @week, @status, @post_at, @plan, @note)`
    )
    .run({ post_at: null, note: null, ...r, plan: r.plan ? JSON.stringify(r.plan) : null });
  return getRun(info.lastInsertRowid);
}

const upcoming = (ev, afterMs) => ev.status === 'scheduled' && new Date(ev.start_time).getTime() > afterMs;

// The week to build: ESPN's current week, or the next one once every game
// of the current week has kicked off (ESPN rolls its week over a day or two
// after the last game).
async function upcomingWeek(league, afterMs) {
  const cur = await fetchCurrentWeek(league);
  if (!cur || !cur.week || !cur.year) return null;
  let events = await fetchScoreboard(league, cur.week, cur.year);
  if (events.some((ev) => upcoming(ev, afterMs))) return { week: cur.week, year: cur.year, events };
  events = await fetchScoreboard(league, cur.week + 1, cur.year);
  return { week: cur.week + 1, year: cur.year, events };
}

const slateCount = (league, year, week) =>
  db.prepare('SELECT COUNT(*) AS c FROM games WHERE league = ? AND season_year = ? AND week = ? AND included = 1').get(league, year, week).c +
  db.prepare('SELECT COUNT(*) AS c FROM props WHERE league = ? AND season_year = ? AND week = ? AND included = 1').get(league, year, week).c;

// Quick-slate: this week's picks by the league's slate rules, saving
// nothing. The admin page checks them in the Slate screen's list, where the
// admin changes what they like and saves as usual.
async function quickPlan(league, week, year) {
  const { config } = getSettings(league);
  const events = await fetchScoreboard(league, week, year);
  return pickGames(config, league, events, Date.now()).plan;
}

// A scheduled build (from tick; slotMs = the build time). With
// "Post automatically" the run is approved and tick posts it at the post
// time. With "Wait for me" it's a draft: the Slate screen fills itself in
// from it the next time an admin opens that week, and they post it there.
async function build(league, { slotMs = Date.now() } = {}) {
  const { config } = getSettings(league);
  const postAt = nextSlot(config.post, slotMs);
  const afterMs = Math.max(Date.now(), postAt);

  const target = await upcomingWeek(league, afterMs);
  if (!target) return insertRun({ league, season_year: 0, week: 0, status: 'skipped', note: 'ESPN didn’t say what week it is (off-season?)' });
  const base = { league, season_year: target.year, week: target.week };

  const active = db
    .prepare("SELECT id FROM auto_slate_runs WHERE league = ? AND season_year = ? AND week = ? AND status IN ('draft','approved','posted')")
    .get(league, target.year, target.week);
  if (active) return insertRun({ ...base, status: 'skipped', note: 'Auto-slate already ran for this week' });
  const existing = slateCount(league, target.year, target.week);
  if (existing > 0) return insertRun({ ...base, status: 'skipped', note: `The week already had a slate (${count(existing, 'pick')}), so it was left alone` });

  const { plan } = pickGames(config, league, target.events, afterMs);
  if (!plan.games.length && !plan.props.length) {
    return insertRun({ ...base, status: 'skipped', note: 'No games fit the slate rules' });
  }
  const auto = config.approval === 'auto';
  const run = insertRun({ ...base, status: auto ? 'approved' : 'draft', post_at: new Date(postAt).toISOString(), plan });
  if (config.notify_admins) {
    const where = `${league} ${await weekText(league, target.year, target.week).catch(() => `Week ${target.week}`)}`;
    const what = `${count(plan.games.filter((g) => g.straight).length, 'game')}, ${count(plan.games.filter((g) => g.spread).length, 'spread pick')}`;
    push
      .notifyAdmins(auto
        ? { title: `${where} auto-slate is set`, body: `${what}. It posts ${new Date(postAt).toLocaleString('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: '2-digit' })} ET.` }
        : { title: `${where} slate is ready for you`, body: `Auto-slate picked ${what}. Open the Slate screen to post it.` })
      .catch((err) => console.error('notifyAdmins:', err.message));
  }
  return run;
}

// Posts an approved run into the real slate. Left alone if an admin has
// posted something for the week since it was built. Games that have kicked
// off since are left out, as is a spread pick on a game that already has
// one; the run's note lists anything left out.
function post(id) {
  const run = getRun(id);
  if (!run || run.status !== 'approved') throw new SlateError('Only an approved auto-slate can post');
  const { league, season_year, week } = run;
  const existing = slateCount(league, season_year, week);
  if (existing > 0) {
    db.prepare("UPDATE auto_slate_runs SET status = 'skipped', note = ?, updated_at = datetime('now') WHERE id = ?")
      .run(`The commissioner posted this week (${count(existing, 'pick')}) before it went up, so it was left alone`, id);
    return getRun(id);
  }
  const now = Date.now();
  const left = [];
  const live = run.plan.games.filter((g) => {
    const ok = new Date(g.event.start_time).getTime() > now;
    if (!ok) left.push(`${g.event.away_team_abbr} @ ${g.event.home_team_abbr} had already started`);
    return ok;
  });

  const straight = live.filter((g) => g.straight).map((g) => ({ ...g.event, points: g.straight.points }));
  if (straight.length) saveGames(straight);
  let spreads = 0;
  for (const g of live.filter((x) => x.spread)) {
    try {
      addSpreadPick({ league, week, season_year, game: g.event, home_line: g.spread.home_line, points: g.spread.points });
      spreads += 1;
    } catch (err) {
      if (!(err instanceof SlateError)) throw err;
      left.push(`${g.event.away_team_abbr} @ ${g.event.home_team_abbr} spread: ${err.message}`);
    }
  }
  const firstKick = live.map((g) => g.event.start_time).sort()[0] || null;
  for (const p of run.plan.props) addProp({ league, week, season_year, question: p.question, locks_at: firstKick, points: p.points });

  const note = [`Posted ${count(straight.length, 'game')}, ${count(spreads, 'spread pick')}, ${count(run.plan.props.length, 'prop')}.`, ...left].join(' ');
  db.prepare("UPDATE auto_slate_runs SET status = 'posted', posted_at = datetime('now'), note = ?, updated_at = datetime('now') WHERE id = ?").run(note, id);
  return getRun(id);
}

// A "Wait for me" run waiting on the Slate screen for this week, or null.
function pendingRun(league, year, week) {
  return readRun(db
    .prepare("SELECT * FROM auto_slate_runs WHERE league = ? AND season_year = ? AND week = ? AND status = 'draft' ORDER BY id DESC LIMIT 1")
    .get(league, year, week));
}

// The admin saved the Slate screen it filled in.
function markPosted(id) {
  const run = getRun(id);
  if (!run || run.status !== 'draft') throw new SlateError('That auto-slate isn’t waiting any more');
  db.prepare("UPDATE auto_slate_runs SET status = 'posted', posted_at = datetime('now'), note = 'Posted from the Slate screen', updated_at = datetime('now') WHERE id = ?").run(id);
  return getRun(id);
}

// The admin dismissed it (a waiting draft, or an approved run before it posts).
function discard(id) {
  const run = getRun(id);
  if (!run || !['draft', 'approved'].includes(run.status)) throw new SlateError('That auto-slate can’t be dismissed');
  db.prepare("UPDATE auto_slate_runs SET status = 'discarded', note = 'Dismissed by the commissioner', updated_at = datetime('now') WHERE id = ?").run(id);
  return getRun(id);
}

// ---------- Scheduler ----------

let ticking = false;
// Called every minute. Builds each enabled league whose build time has come
// round (once per scheduled time), then posts approved runs that are due.
async function tick(nowMs = Date.now()) {
  if (ticking) return;
  ticking = true;
  try {
    for (const league of LEAGUES) {
      const { config, last_build_slot } = getSettings(league);
      if (!config.enabled) continue;
      const slotMs = lastSlot(config.build, nowMs);
      const slotIso = new Date(slotMs).toISOString();
      if (last_build_slot === slotIso) continue;
      // Claim this build time first, so a slow or failed build isn't retried every minute.
      db.prepare(
        `INSERT INTO auto_slate_settings (league, config, last_build_slot) VALUES (?, ?, ?)
         ON CONFLICT(league) DO UPDATE SET last_build_slot = excluded.last_build_slot`
      ).run(league, JSON.stringify(config), slotIso);
      if (!last_build_slot || nowMs - slotMs > BUILD_GRACE_MS) continue; // just turned on, or long missed
      try {
        const run = await build(league, { slotMs });
        console.log(`[auto-slate] ${league}: ${run.status}${run.note ? ` (${run.note})` : ''}`);
      } catch (err) {
        console.error(`[auto-slate] ${league} build failed:`, err.message);
        insertRun({ league, season_year: 0, week: 0, status: 'failed', note: err.message });
      }
    }

    const due = db
      .prepare("SELECT id, post_at FROM auto_slate_runs WHERE status = 'approved'")
      .all()
      .filter((r) => !r.post_at || new Date(r.post_at).getTime() <= nowMs);
    for (const r of due) {
      try {
        const run = post(r.id);
        console.log(`[auto-slate] run ${r.id} ${run.status}: ${run.note}`);
      } catch (err) {
        console.error(`[auto-slate] posting run ${r.id} failed:`, err.message);
        db.prepare("UPDATE auto_slate_runs SET status = 'failed', note = ?, updated_at = datetime('now') WHERE id = ?").run(err.message, r.id);
      }
    }
  } finally {
    ticking = false;
  }
}

// When each enabled league next builds and posts, for the settings page.
function nextTimes(league, nowMs = Date.now()) {
  const { config } = getSettings(league);
  const buildMs = nextSlot(config.build, nowMs);
  return { build_at: new Date(buildMs).toISOString(), post_at: new Date(nextSlot(config.post, buildMs)).toISOString() };
}

module.exports = {
  LEAGUES, DEFAULTS, defaultsFor, normalizeConfig, getSettings, saveSettings,
  lastSlot, nextSlot, etParts, halfLine, pickGames,
  quickPlan, build, getRun, recentRuns, pendingRun, markPosted, post, discard, tick, nextTimes,
};
