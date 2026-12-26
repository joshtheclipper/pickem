// Pulls schedule/score data from ESPN's public (unauthenticated) scoreboard API.
// This is the same JSON feed the espn.com site uses and requires no API key.

// Overridable so a host whose IP ESPN blocks can route through a relay.
// Trailing slashes are trimmed so either form works in the env var.
const ESPN_API_BASE = (process.env.ESPN_API_BASE || 'https://site.api.espn.com').replace(/\/+$/, '');

const LEAGUE_PATHS = {
  NFL: 'football/nfl',
  NCAAF: 'football/college-football',
  NCAAB: 'basketball/mens-college-basketball',
};

// --- NCAA basketball weeks ---
// ESPN's college basketball feed has no week numbers, only dates, so we
// number our own: weeks run Monday-Sunday (US Eastern dates, the same
// calendar ESPN's ?dates= param uses), and Week 1 starts on the first
// Monday of November — the usual opening day. A season is labeled by the
// year it tips off (the 2026-27 season is "2026"), like football; ESPN
// itself calls that season 2027.
const NCAAB_MAX_WEEK = 22; // comfortably past Selection Sunday

// Week 1's Monday for a season, as a UTC-midnight Date standing in for an
// Eastern calendar date.
function ncaabSeasonStart(seasonYear) {
  const nov1 = new Date(Date.UTC(seasonYear, 10, 1));
  const offset = (8 - nov1.getUTCDay()) % 7; // days until Monday (0 if Nov 1 is one)
  return new Date(Date.UTC(seasonYear, 10, 1 + offset));
}

// The 7 ESPN date strings (YYYYMMDD) for a given season/week.
function ncaabWeekDates(seasonYear, week) {
  const start = ncaabSeasonStart(seasonYear);
  const out = [];
  for (let i = 0; i < 7; i += 1) {
    const d = new Date(start.getTime() + ((week - 1) * 7 + i) * 86400000);
    out.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  return out;
}

// Today's Eastern calendar date as a UTC-midnight Date.
function easternToday(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(new Date(nowMs));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
}

// Season a date falls in: tipoff is in November, so Jan-Jul belong to the
// season that started the previous fall.
function ncaabSeasonYearFor(nowMs = Date.now()) {
  const today = easternToday(nowMs);
  return today.getUTCMonth() <= 6 ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
}

// The week today falls in for a season, or null outside the regular season.
function ncaabWeekFor(seasonYear, nowMs = Date.now()) {
  const days = Math.floor((easternToday(nowMs) - ncaabSeasonStart(seasonYear)) / 86400000);
  const week = Math.floor(days / 7) + 1;
  return days >= 0 && week <= NCAAB_MAX_WEEK ? week : null;
}

async function fetchJson(url, what, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`ESPN API error (${res.status}) for ${what}`);
  return res.json();
}

// One of our NCAAB weeks = 7 daily scoreboards (the feed won't take a date
// range). groups=50 is Division I. Postseason games (season.type 3 — the
// NCAA tournament, NIT, etc.) are left out: this is regular season only.
async function fetchNcaabWeek(week, year) {
  const path = LEAGUE_PATHS.NCAAB;
  const days = await Promise.all(
    ncaabWeekDates(year, week).map((date) => {
      const params = new URLSearchParams({ dates: date, groups: '50', limit: '500' });
      return fetchJson(
        `${ESPN_API_BASE}/apis/site/v2/sports/${path}/scoreboard?${params.toString()}`,
        `NCAAB ${date}`
      );
    })
  );
  const seen = new Set();
  const events = [];
  for (const data of days) {
    for (const ev of data.events || []) {
      if (seen.has(ev.id)) continue;
      if (ev.season && Number(ev.season.type) === 3) continue;
      seen.add(ev.id);
      events.push(normalizeEvent(ev, 'NCAAB', year, week));
    }
  }
  events.sort((a, b) => new Date(a.start_time) - new Date(b.start_time));
  return events;
}

/**
 * Division I conferences for the admin's conference filter:
 * [{ id, name, short }], sorted by short name.
 */
// Every team ESPN lists for a league (all of college football's divisions,
// Division I basketball), as { abbr, name, short, nickname, location } for the
// Auto-slate team-name check.
async function fetchTeams(league) {
  const data = await fetchJson(`${ESPN_API_BASE}/apis/site/v2/sports/${LEAGUE_PATHS[league]}/teams?limit=1000`, `${league} teams`);
  const list = (((data.sports || [])[0] || {}).leagues || [])[0];
  return ((list && list.teams) || [])
    .map(({ team: t }) => ({ abbr: t.abbreviation, name: t.displayName, short: t.shortDisplayName, nickname: t.name, location: t.location }))
    .filter((t) => t.abbr);
}

async function fetchNcaabConferences() {
  const data = await fetchJson(
    `${ESPN_API_BASE}/apis/site/v2/sports/${LEAGUE_PATHS.NCAAB}/scoreboard/conferences?groups=50`,
    'NCAAB conferences'
  );
  return (data.conferences || [])
    .filter((c) => c.parentGroupId === '50')
    .map((c) => ({ id: String(c.groupId), name: c.name, short: c.shortName || c.name }))
    .sort((a, b) => a.short.localeCompare(b.short));
}

// --- Football postseason weeks ---
// ESPN puts the postseason under seasontype 3 with its own week values, so
// asking for "regular-season Week 16" finds nothing. We keep counting past
// the last regular-season week instead (the college bowls start at Week 16
// when the regular season ends at 15), and translate back here. The
// postseason calendar comes in two shapes:
//   NFL   - one entry per round (Wild Card, Divisional, ...), each a real
//           week: one of our weeks per entry.
//   NCAAF - "Bowls" spans the whole postseason (mid-Dec to late Jan), with
//           "CFP" inside it. We cut it into weeks on the regular season's
//           Monday-to-Monday cadence; the first one starts where the
//           postseason does.
const WEEK_MS = 7 * 86400000;

// ESPN's endDate is the last minute of a range ("...T07:59Z", with the next
// one starting at 08:00Z); +1 minute makes it an exclusive end.
function calRange(entry) {
  const start = Date.parse(entry.startDate);
  const end = Date.parse(entry.endDate) + 60000;
  return { value: Number(entry.value), label: entry.label || entry.alternateLabel || '', start, end };
}

// The postseason as our weeks: [{ week, start, end, espnWeeks, label }],
// where espnWeeks are the seasontype-3 week values whose games can fall in
// that [start, end) and label is ESPN's name for it ("Wild Card", or
// "Bowls" for every college week). null if the calendar lacks either block.
function postseasonWeeks(cal) {
  if (!Array.isArray(cal)) return null;
  const block = (v) => cal.find((b) => b && Number(b.value) === v && Array.isArray(b.entries) && b.entries.length);
  const reg = block(2);
  const post = block(3);
  if (!reg || !post) return null;

  const lastReg = calRange(reg.entries[reg.entries.length - 1]);
  const entries = post.entries.map(calRange)
    .filter((e) => !Number.isNaN(e.start) && !Number.isNaN(e.end))
    .sort((a, b) => a.start - b.start);
  if (Number.isNaN(lastReg.value) || Number.isNaN(lastReg.start) || !entries.length) return null;

  const overlapping = entries.some((e, i) => i > 0 && e.start < entries[i - 1].end);
  let ranges;
  if (!overlapping) {
    ranges = entries.map((e) => ({ start: e.start, end: e.end, label: e.label }));
  } else {
    // Every week is named after the entry spanning the most of the
    // postseason ("Bowls", not "CFP").
    const widest = entries.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
    const postStart = Math.min(...entries.map((e) => e.start));
    const postEnd = Math.max(...entries.map((e) => e.end));
    ranges = [];
    for (let s = lastReg.start + WEEK_MS; s < postEnd; s += WEEK_MS) {
      ranges.push({
        start: ranges.length ? s : Math.min(s, postStart),
        end: Math.min(s + WEEK_MS, postEnd),
        label: widest.label,
      });
    }
  }
  return ranges.map((r, i) => ({
    week: lastReg.value + 1 + i,
    start: r.start,
    end: r.end,
    espnWeeks: entries.filter((e) => e.start < r.end && r.start < e.end).map((e) => e.value),
    label: r.label,
  }));
}

// A season's calendar barely changes, so it's cached per league/year.
// fetchCurrentWeek fills in the current season's as a side effect.
const calendarCache = new Map(); // `${league}|${year}` -> { at, cal }
const CALENDAR_TTL_OK = 12 * 60 * 60 * 1000;
const CALENDAR_TTL_ERR = 5 * 60 * 1000;

async function fetchSeasonCalendar(league, year) {
  const key = `${league}|${year}`;
  const hit = calendarCache.get(key);
  if (hit && Date.now() - hit.at < (hit.cal ? CALENDAR_TTL_OK : CALENDAR_TTL_ERR)) return hit.cal;
  let cal = null;
  try {
    // Any scoreboard for the season carries its calendar.
    const params = new URLSearchParams({ year: String(year), seasontype: '2', week: '1' });
    if (league === 'NCAAF') params.set('groups', '80');
    const data = await fetchJson(
      `${ESPN_API_BASE}/apis/site/v2/sports/${LEAGUE_PATHS[league]}/scoreboard?${params.toString()}`,
      `${league} ${year} calendar`
    );
    cal = (data.leagues && data.leagues[0] && data.leagues[0].calendar) || null;
  } catch (err) {
    console.error(`ESPN calendar lookup failed for ${league} ${year}:`, err.message);
  }
  calendarCache.set(key, { at: Date.now(), cal: cal || (hit && hit.cal) || null });
  return calendarCache.get(key).cal;
}

// Our postseason week for a league/year/week, or null for a regular-season
// week (or when the calendar can't be had, which leaves the plain
// regular-season lookup to run as before).
async function postseasonWeek(league, year, week) {
  const weeks = postseasonWeeks(await fetchSeasonCalendar(league, year));
  return (weeks && weeks.find((w) => w.week === week)) || null;
}

// "Dec 13–20" / "Dec 28–Jan 3": the Eastern dates a [start, end) covers.
function easternRangeText(start, end) {
  const fmt = (ms, opts) => new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/New_York', ...opts });
  // ESPN's weeks turn over in the small hours Eastern (3 a.m.), so the
  // last day is the one before the end's date.
  const last = end - 12 * 60 * 60 * 1000;
  const sameMonth = fmt(start, { month: 'short' }) === fmt(last, { month: 'short' });
  return `${fmt(start, { month: 'short', day: 'numeric' })}–${fmt(last, sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' })}`;
}

/**
 * ESPN's names for a football season's postseason weeks, keyed by our week
 * number: { 19: { name: 'Wild Card', dates: null }, ... }. When several of
 * our weeks share a name (the college bowl weeks) each also gets its dates,
 * to tell them apart. Regular-season weeks aren't listed: they're just
 * "Week N". Empty for NCAAB, or when ESPN's calendar can't be had.
 */
async function fetchWeekNames(league, year) {
  if (!football(league)) return {};
  const weeks = postseasonWeeks(await fetchSeasonCalendar(league, Number(year))) || [];
  const out = {};
  for (const w of weeks) {
    if (!w.label) continue;
    const shared = weeks.filter((x) => x.label === w.label).length > 1;
    out[w.week] = { name: w.label, dates: shared ? easternRangeText(w.start, w.end) : null };
  }
  return out;
}

// "Week 7", or a postseason week's name: "Wild Card", "Bowls (Dec 13–20)".
async function weekText(league, year, week) {
  const named = (await fetchWeekNames(league, year))[week];
  if (!named) return `Week ${week}`;
  return named.dates ? `${named.name} (${named.dates})` : named.name;
}

// Every postseason game in one of our weeks: each ESPN postseason week that
// overlaps it, kept to the games that kick off inside it.
async function fetchPostseasonWeek(league, year, pw) {
  const path = LEAGUE_PATHS[league];
  const pages = await Promise.all(
    pw.espnWeeks.map((espnWeek) => {
      const params = new URLSearchParams({
        week: String(espnWeek), seasontype: '3', year: String(year), limit: '500',
      });
      if (league === 'NCAAF') params.set('groups', '80');
      return fetchJson(
        `${ESPN_API_BASE}/apis/site/v2/sports/${path}/scoreboard?${params.toString()}`,
        `${league} week ${pw.week} (postseason ${espnWeek})`
      );
    })
  );
  const seen = new Set();
  const events = [];
  for (const data of pages) {
    for (const ev of data.events || []) {
      const t = Date.parse(ev.date);
      if (seen.has(ev.id) || !(t >= pw.start && t < pw.end)) continue;
      seen.add(ev.id);
      events.push(normalizeEvent(ev, league, year, pw.week));
    }
  }
  events.sort((a, b) => new Date(a.start_time) - new Date(b.start_time));
  return events;
}

/**
 * Fetch the scoreboard for a given league/week/year.
 * league: 'NFL' | 'NCAAF' | 'NCAAB'
 * week: integer, our week number (past the regular season it's a
 *       postseason week; see postseasonWeeks)
 * year: integer (season year, e.g. 2026)
 */
async function fetchScoreboard(league, week, year) {
  const path = LEAGUE_PATHS[league];
  if (!path) throw new Error(`Unknown league: ${league}`);
  if (league === 'NCAAB') return fetchNcaabWeek(Number(week), Number(year));

  const pw = await postseasonWeek(league, Number(year), Number(week));
  if (pw) return fetchPostseasonWeek(league, Number(year), pw);

  const params = new URLSearchParams({
    week: String(week),
    seasontype: '2',
    year: String(year),
  });
  // groups=80 restricts college football to FBS (top division) so we don't
  // pull in hundreds of small-school games.
  if (league === 'NCAAF') params.set('groups', '80');

  const url = `${ESPN_API_BASE}/apis/site/v2/sports/${path}/scoreboard?${params.toString()}`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`ESPN API error (${res.status}) for ${league} week ${week}`);
  }
  const data = await res.json();
  return (data.events || []).map((ev) => normalizeEvent(ev, league, year, week));
}

/**
 * Ask ESPN what week it currently is for a league, straight from their
 * scoreboard feed — independent of whatever slate our admin has (or hasn't)
 * entered. Called with no week param, so ESPN answers with "the week we're
 * in right now", which rolls over to the next week a day or two after that
 * week's last game.
 *
 * Returns { week, seasontype, year }. `week` is our week number: a
 * regular-season week, or during the postseason one of the weeks counted on
 * past it (see postseasonWeeks). null in the preseason and off-season, so
 * callers can fall back to their own estimate rather than showing a bogus
 * number.
 */
async function fetchCurrentWeek(league) {
  const path = LEAGUE_PATHS[league];
  if (!path) throw new Error(`Unknown league: ${league}`);
  if (league === 'NCAAB') {
    // Our own week numbering, so this is just date math.
    const year = ncaabSeasonYearFor();
    return { week: ncaabWeekFor(year), seasontype: 2, year };
  }

  const params = new URLSearchParams();
  if (league === 'NCAAF') params.set('groups', '80');
  const qs = params.toString();
  const url = `${ESPN_API_BASE}/apis/site/v2/sports/${path}/scoreboard${qs ? `?${qs}` : ''}`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`ESPN API error (${res.status}) fetching current week for ${league}`);
  }
  const data = await res.json();

  const seasontype = data.season && data.season.type;
  const year = (data.season && data.season.year) || null;

  // Prefer the calendar: it carries a real [startDate, endDate) for each
  // week, so we pin the week to today's date rather than trusting whenever
  // ESPN happens to flip data.week.number.
  const now = Date.now();
  const cal = data.leagues && data.leagues[0] && data.leagues[0].calendar;
  if (year && Array.isArray(cal)) calendarCache.set(`${league}|${year}`, { at: now, cal });
  const calWeek = regularSeasonWeekFromCalendar(cal, now);
  if (calWeek) return { week: calWeek, seasontype: 2, year };
  const postWeek = (postseasonWeeks(cal) || []).find((w) => w.start <= now && now < w.end);
  if (postWeek) return { week: postWeek.week, seasontype: 3, year };

  // Fallback: ESPN's own "current week" pointer, but only trust it during
  // the regular season (seasontype 2) — a preseason "Week 2" is not our
  // Week 2.
  if (seasontype === 2 && data.week && data.week.number) {
    return { week: Number(data.week.number), seasontype, year };
  }

  return { week: null, seasontype, year };
}

// Walk ESPN's calendar for the regular-season block and return the week
// number whose date range spans `nowMs`. Returns null if the calendar isn't
// the nested shape, or nothing spans now (e.g. we're in the preseason gap
// before Week 1).
function regularSeasonWeekFromCalendar(cal, nowMs) {
  if (!Array.isArray(cal)) return null;
  for (const block of cal) {
    if (!block || typeof block !== 'object' || !Array.isArray(block.entries)) continue;
    if (block.value != null && Number(block.value) !== 2) continue; // regular season only
    for (const entry of block.entries) {
      const start = entry.startDate ? Date.parse(entry.startDate) : NaN;
      const end = entry.endDate ? Date.parse(entry.endDate) : NaN;
      if (!Number.isNaN(start) && !Number.isNaN(end) && start <= nowMs && nowMs < end) {
        return Number(entry.value);
      }
    }
  }
  return null;
}

const football = (league) => league === 'NFL' || league === 'NCAAF';

// ESPN play types that read badly on their own.
const PLAY_RENAMES = { 'End Period': 'End of quarter' };

const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The abbreviation of the team that called a timeout, from ESPN's play
// text: "Timeout #1 by NE at 09:05." (NFL) or "Timeout Indiana, clock
// 10:37" (college). Longest names are tried first so "Texas A&M" isn't
// read as "Texas". '' when it can't tell.
function timeoutTeam(text, sides) {
  if (!text) return '';
  const names = [];
  for (const c of [sides.home, sides.away]) {
    const t = c.team || {};
    for (const n of [t.abbreviation, t.location, t.shortDisplayName, t.displayName, t.name]) {
      if (n) names.push([n, t.abbreviation || '']);
    }
  }
  names.sort((a, b) => b[0].length - a[0].length);
  for (const [n, abbr] of names) {
    if (new RegExp(`(?:\\bby|^\\s*Timeout)\\s+${escapeRegExp(n)}(?![\\w&])`, 'i').test(text)) return abbr;
  }
  return '';
}

// A stoppage worth naming next to the down & distance: who called a
// timeout, an official's (TV) timeout, the two-minute warning. null for
// any other play.
function stoppageLabel(lp, sides) {
  const type = lp && lp.type && lp.type.text;
  if (!type) return null;
  if (/^official timeout/i.test(type)) return 'TV timeout';
  if (/timeout/i.test(type)) {
    const team = timeoutTeam(lp.text, sides);
    return team ? `${team} timeout` : 'Timeout';
  }
  if (/two.minute warning/i.test(type)) return 'Two-minute warning';
  return null;
}

// How a drive ended, as the play to name after a TV timeout. ESPN's codes
// from the drive a play belongs to (lastPlay.drive.result). `by` is whose
// play it was, relative to the team ESPN gives the ball next: the scorer
// kicks off ('ball'), except after a safety, and after a missed field goal
// the other team takes over ('other').
const DRIVE_RESULTS = {
  TD: { label: 'Touchdown', by: 'ball' },
  FG: { label: 'Field Goal Good', by: 'ball' },
  'MISSED FG': { label: 'Field Goal Missed', by: 'other' },
  SF: { label: 'Safety', by: 'other' },
  SAFETY: { label: 'Safety', by: 'other' },
  'INT TD': { label: 'Pick-six', by: 'ball' },
  'FUMBLE TD': { label: 'Fumble Return TD', by: 'ball' },
  'PUNT TD': { label: 'Punt Return TD', by: 'ball' },
};
function driveResult(result) {
  if (!result) return null;
  const r = String(result).toUpperCase();
  return DRIVE_RESULTS[r] || (/\bTD$/.test(r) ? { label: 'Touchdown', by: 'ball' } : null);
}

// What a live football card shows when ESPN has no down & distance: right
// after a score, around the try and kickoff, between quarters. A stoppage
// is named as above; when it's the break before a kickoff (ESPN's down is
// -1) it adds the play that led to it ("TV timeout · Last play: MIN
// Touchdown"), or "Kickoff next" when it wasn't a score or a field goal. A scoring play gets the team in front
// ("MIN Field Goal Good"); any other play is its type. Failing all that,
// who has the ball, then ESPN's status ("Halftime"). Never null, so a live
// football card always has the strip.
//
// Whose play it was: before a kickoff ESPN gives the ball to the kicking
// team, which is the team that just scored (see DRIVE_RESULTS for the
// exceptions).
function betweenPlaysLabel(sit, statusType, sides, possession) {
  const abbrFor = (teamId) => {
    for (const c of [sides.home, sides.away]) {
      if (c.team && teamId != null && String(c.team.id) === String(teamId)) return c.team.abbreviation || '';
    }
    return '';
  };
  const sideAbbr = (side) => (sides[side] && sides[side].team && sides[side].team.abbreviation) || '';
  const lp = sit && sit.lastPlay;
  const kickoffNext = sit.down === -1;
  const stoppage = stoppageLabel(lp, sides);
  if (stoppage) {
    if (!kickoffNext) return stoppage;
    const drive = driveResult(lp.drive && lp.drive.result);
    if (!drive) return `${stoppage} · Kickoff next`;
    const side = !possession ? null : drive.by === 'ball' ? possession : possession === 'home' ? 'away' : 'home';
    const team = side ? sideAbbr(side) : '';
    return `${stoppage} · Last play: ${team ? `${team} ` : ''}${drive.label}`;
  }
  const type = lp && lp.type && lp.type.text ? lp.type.text.replace(/\s*\(.*\)\s*$/, '').trim() : '';
  if (type) {
    const label = PLAY_RENAMES[type] || type;
    // The team goes in front of a score, and of a missed field goal too.
    const team = lp.scoreValue > 0 || /field goal/i.test(type) ? abbrFor(lp.team && lp.team.id) : '';
    return team ? `${team} ${label}` : label;
  }
  if (possession) {
    const abbr = possession === 'home' ? abbrFor(sides.home.team && sides.home.team.id) : abbrFor(sides.away.team && sides.away.team.id);
    if (abbr) return `${abbr} ball`;
  }
  return (statusType && statusType.description) || 'In progress';
}

function normalizeEvent(ev, league, seasonYear, week) {
  const comp = ev.competitions && ev.competitions[0];
  const competitors = (comp && comp.competitors) || [];
  const home = competitors.find((c) => c.homeAway === 'home') || {};
  const away = competitors.find((c) => c.homeAway === 'away') || {};

  const statusType = comp && comp.status && comp.status.type;
  let status = 'scheduled';
  if (statusType) {
    if (statusType.completed) status = 'final';
    else if (statusType.state === 'in') status = 'in_progress';
  }

  // e.g. "8:23 - 3rd Quarter"; only used client-side while status is
  // in_progress, but harmless to store otherwise.
  const status_detail = statusType ? statusType.shortDetail : null;

  let winner = null;
  if (status === 'final') {
    const homeScore = Number(home.score);
    const awayScore = Number(away.score);
    if (homeScore > awayScore) winner = 'home';
    else if (awayScore > homeScore) winner = 'away';
    else winner = 'tie';
  }

  // Live football situation: who has the ball and the down & distance.
  // ESPN only fills these while a play is on (and never for basketball),
  // so anything else, halftime included, leaves them null.
  const sit = status === 'in_progress' && comp && comp.situation;
  const possId = sit && sit.possession ? String(sit.possession) : null;
  const possession = possId && home.team && String(home.team.id) === possId ? 'home'
    : possId && away.team && String(away.team.id) === possId ? 'away'
    : null;
  // Around a try or kickoff ESPN can send a down-less " & Goal at IU 3";
  // that's no down & distance at all.
  const ddText = sit && sit.downDistanceText ? sit.downDistanceText.trim() : '';
  const hasDown = !!ddText && !ddText.startsWith('&');
  const down_distance = hasDown ? ddText : null;
  const down_distance_short = hasDown ? sit.shortDownDistanceText || null : null;
  const red_zone = sit && sit.isRedZone ? 1 : 0;
  // Live football only: alongside a down & distance, a stoppage ("NE
  // timeout"); without one, what's going on instead (see betweenPlaysLabel).
  const sides = { home, away };
  const last_play = !football(league) || status !== 'in_progress' ? null
    : down_distance ? stoppageLabel(sit.lastPlay, sides)
    : betweenPlaysLabel(sit, statusType, sides, possession);

  // AP Top 25 rank, when ESPN includes it. curatedRank.current is 1-25 for
  // ranked teams; anything else (commonly 99) means unranked.
  const homeRankRaw = home.curatedRank && home.curatedRank.current;
  const awayRankRaw = away.curatedRank && away.curatedRank.current;
  const home_rank = homeRankRaw && homeRankRaw <= 25 ? homeRankRaw : null;
  const away_rank = awayRankRaw && awayRankRaw <= 25 ? awayRankRaw : null;

  // Betting line, display-only — not used for grading (picks are graded
  // straight-up by winner, never against the spread).
  const odds = comp && comp.odds && comp.odds[0];
  let odds_summary = null;
  if (odds) {
    const parts = [];
    if (odds.details) parts.push(odds.details);
    if (odds.overUnder) parts.push(`O/U ${odds.overUnder}`);
    odds_summary = parts.length ? parts.join(' · ') : null;
  }

  return {
    espn_event_id: ev.id,
    league,
    season_year: seasonYear,
    week,
    start_time: ev.date,
    home_team: (home.team && home.team.displayName) || 'TBD',
    home_team_abbr: (home.team && home.team.abbreviation) || '',
    home_team_logo: home.team && home.team.logo,
    home_team_id: (home.team && home.team.id) || null,
    away_team: (away.team && away.team.displayName) || 'TBD',
    away_team_abbr: (away.team && away.team.abbreviation) || '',
    away_team_logo: away.team && away.team.logo,
    away_team_id: (away.team && away.team.id) || null,
    // ESPN conference ids, for the admin's NCAAB conference filter. Not
    // stored — only used while building the slate.
    home_conf_id: (home.team && home.team.conferenceId) || null,
    away_conf_id: (away.team && away.team.conferenceId) || null,
    home_score: home.score !== undefined ? Number(home.score) : null,
    away_score: away.score !== undefined ? Number(away.score) : null,
    status,
    status_detail,
    possession,
    down_distance,
    down_distance_short,
    red_zone,
    last_play,
    winner,
    home_rank,
    away_rank,
    odds_summary,
    short_name: ev.shortName,
    name: ev.name,
  };
}

/**
 * A team's full regular-season schedule, for the "View matchup" panel.
 * Only completed games are returned. Note this feed's competitor.score is an
 * object ({ value, displayValue }), unlike the scoreboard feed's plain value.
 *
 * Returns { record, standing, games: [{ date, week, home_away, opponent_abbr,
 * opponent_logo, opponent_rank, team_score, opp_score, result }] } where
 * record/standing are ESPN's *current* summaries ("2-0", "1st in AFC East").
 */
async function fetchTeamSchedule(league, teamId, year) {
  const path = LEAGUE_PATHS[league];
  if (!path) throw new Error(`Unknown league: ${league}`);

  // ESPN labels a basketball season by the year it ends; we use the year it starts.
  const espnSeason = league === 'NCAAB' ? Number(year) + 1 : year;
  const params = new URLSearchParams({ season: String(espnSeason), seasontype: '2' });
  const url = `${ESPN_API_BASE}/apis/site/v2/sports/${path}/teams/${encodeURIComponent(teamId)}/schedule?${params.toString()}`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`ESPN API error (${res.status}) fetching schedule for team ${teamId}`);
  }
  const data = await res.json();
  const team = data.team || {};
  const scoreOf = (c) => {
    const s = c && c.score;
    if (s == null) return null;
    const n = Number(typeof s === 'object' ? s.value : s);
    return Number.isFinite(n) ? n : null;
  };

  const games = [];
  for (const ev of data.events || []) {
    const comp = ev.competitions && ev.competitions[0];
    if (!comp || !(comp.status && comp.status.type && comp.status.type.completed)) continue;
    const competitors = comp.competitors || [];
    const us = competitors.find((c) => c.team && String(c.team.id) === String(teamId));
    const them = competitors.find((c) => c !== us);
    if (!us || !them) continue;

    const teamScore = scoreOf(us);
    const oppScore = scoreOf(them);
    if (teamScore == null || oppScore == null) continue;

    const oppRank = them.curatedRank && them.curatedRank.current;
    const oppTeam = them.team || {};
    games.push({
      date: ev.date,
      week: ev.week && ev.week.number ? Number(ev.week.number) : null,
      home_away: us.homeAway === 'away' ? 'away' : 'home',
      opponent_abbr: oppTeam.abbreviation || oppTeam.displayName || 'TBD',
      opponent_logo: (oppTeam.logos && oppTeam.logos[0] && oppTeam.logos[0].href) || oppTeam.logo || null,
      opponent_rank: oppRank && oppRank <= 25 ? oppRank : null,
      team_score: teamScore,
      opp_score: oppScore,
      result: teamScore > oppScore ? 'W' : teamScore < oppScore ? 'L' : 'T',
    });
  }
  games.sort((a, b) => new Date(a.date) - new Date(b.date));

  return {
    record: team.recordSummary || null,
    standing: team.standingSummary || null,
    games,
  };
}

// Neutral-site games (conference title games, bowls) have no real home team,
// and ESPN sometimes changes which side it calls home after we've saved the
// game. Picks ('home'/'away') and spread lines are tied to the sides as we
// saved them, so when ESPN's home is our away (and vice versa) this swaps
// ESPN's per-side fields back onto our sides. Matched by abbreviation,
// which nothing rewrites after the game is saved (team ids can be).
const SIDE_PAIRS = [
  ['home_team', 'away_team'],
  ['home_team_abbr', 'away_team_abbr'],
  ['home_team_logo', 'away_team_logo'],
  ['home_team_id', 'away_team_id'],
  ['home_conf_id', 'away_conf_id'],
  ['home_score', 'away_score'],
  ['home_rank', 'away_rank'],
];
const otherSide = (s) => (s === 'home' ? 'away' : s === 'away' ? 'home' : s);

function alignToSavedSides(ev, saved) {
  if (!ev || !saved || !ev.home_team_abbr || ev.home_team_abbr === ev.away_team_abbr) return ev;
  const flipped = ev.home_team_abbr === saved.away_team_abbr && ev.away_team_abbr === saved.home_team_abbr;
  if (!flipped) return ev;
  const out = { ...ev };
  for (const [h, a] of SIDE_PAIRS) {
    out[h] = ev[a];
    out[a] = ev[h];
  }
  out.winner = otherSide(ev.winner);
  out.possession = otherSide(ev.possession);
  return out;
}

// --- In-game stats ---
// [label, stat name(s) in ESPN's feed (first one present wins), how to read it]
//   num: a plain number   made: "6-11" -> 6/11, compared by percentage
//   clock: "23:41"        low: fewer is better
const FOOTBALL_STATS = [
  ['Total yards', ['totalYards'], 'num'],
  ['Passing', ['netPassingYards'], 'num'],
  ['Rushing', ['rushingYards'], 'num'],
  ['First downs', ['firstDowns'], 'num'],
  ['3rd down', ['thirdDownEff'], 'made'],
  ['Red zone', ['redZoneAttempts'], 'made'], // NFL only
  ['Turnovers', ['turnovers'], 'low'],
  ['Possession', ['possessionTime'], 'clock'],
];
const BASKETBALL_STATS = [
  ['Field goals', ['fieldGoalsMade-fieldGoalsAttempted'], 'made'],
  ['3-pointers', ['threePointFieldGoalsMade-threePointFieldGoalsAttempted'], 'made'],
  ['Free throws', ['freeThrowsMade-freeThrowsAttempted'], 'made'],
  ['Rebounds', ['totalRebounds'], 'num'],
  ['Assists', ['assists'], 'num'],
  ['Turnovers', ['totalTurnovers', 'turnovers'], 'low'],
  ['Points in paint', ['pointsInPaint'], 'num'],
  ['Largest lead', ['largestLead'], 'num'],
];
const FOOTBALL_LEADERS = [['Passing yards', 'passingYards'], ['Rushing yards', 'rushingYards'], ['Receiving yards', 'receivingYards']];
const BASKETBALL_LEADERS = [['Points', 'points'], ['Rebounds', 'rebounds'], ['Assists', 'assists']];

// A stat as { text, n }: what to show, and the number the two sides are
// compared by. null when ESPN's value isn't in the expected form.
function readStat(raw, kind) {
  const text = raw == null ? '' : String(raw).trim();
  if (kind === 'made' || kind === 'clock') {
    const m = text.match(kind === 'made' ? /^(\d+)[-/](\d+)$/ : /^(\d+):(\d+)$/);
    if (!m) return null;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return kind === 'made' ? { text: `${a}/${b}`, n: b ? (a / b) * 100 : 0 } : { text, n: a * 60 + b };
  }
  const n = Number(text);
  return text && Number.isFinite(n) ? { text, n } : null;
}

const WIN_PROB_POINTS = 120;

// How far into the game a period and clock are, as a number to compare by
// (the clock counts down): 'Q2 0:16' is after 'Q2 2:00'. null if unreadable.
function gameTime(period, clock) {
  const m = String(clock).match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/); // '3:27', or '41.2' in basketball
  return period && m ? period * 10000 - (Number(m[1] || 0) * 60 + Number(m[2])) : null;
}

// ESPN's scoring text, cut down to fit one line on a phone:
//   "Rome Odunze 1 Yd pass from Caleb Williams (Cairo Santos Kick)" -> "R. Odunze 1 yd catch"
//   "Savion Williams 14 Yd pass from ... (Two-Point Pass Conversion Failed)" -> "S. Williams 14 yd catch, 2pt failed"
// A made extra point goes without saying. Wording we don't know is kept.
function shortPlayText(raw) {
  let text = String(raw || '').replace(/\s+/g, ' ').trim();
  let extra = '';
  const pat = text.match(/PAT (?:Attempt )?(failed|blocked)/i);
  if (pat) extra = `, kick ${pat[1].toLowerCase()}`;
  else if (/two-point.*failed/i.test(text)) extra = ', 2pt failed';
  else if (/for two-point conversion/i.test(text)) extra = ', 2pt good';
  if (extra || /\bkick\s*\)$/i.test(text)) text = text.replace(/(\s*\([^()]*\))+$/, ''); // ESPN sometimes repeats it

  const m = text.match(/^(.+?) (\d+) yds? (.+)$/i);
  if (!m) return text + extra;
  const how = /^pass from /i.test(m[3]) ? 'catch' : /^(rush|run)$/i.test(m[3]) ? 'run' : m[3].toLowerCase();
  // "Rome Odunze" -> "R. Odunze"; "D.J. Reed" is already short.
  const [first, ...rest] = m[1].split(' ');
  const who = rest.length && !first.includes('.') ? `${first[0]}. ${rest.join(' ')}` : m[1];
  return `${who} ${m[2]} yd ${how}${extra}`;
}

// 'TD', 'FG' or 'SAF' for one of ESPN's scoring plays.
function scoreTag(p) {
  const name = (p.scoringType && p.scoringType.name) || p.text || '';
  return /field.goal|\bfg\b/i.test(name) ? 'FG' : /safety/i.test(name) ? 'SAF' : 'TD';
}

// Game order for { time, total, made }. College clocks often stand still for
// several plays; then the lower score came first, and the play that made a
// score (`made`) before the others at that score. After that, as listed.
function byGameTime(a, b) {
  return a.time - b.time || a.total - b.total || b.made - a.made;
}

// An interception or lost fumble (who had the ball before and after, and a
// line of text), or null for any other play. Goes by ESPN's play type: it's corrected after a replay review and is 'Penalty' on a no-play,
// while the text still tells the whole story.
function turnoverOf(p) {
  const type = (p.type && p.type.text) || '';
  const [start, end] = [p.start, p.end].map((s) => String((s && s.team && s.team.id) || ''));
  const picked = /intercept/i.test(type);
  const lost = /\(opponent\)|opp fumble/i.test(type) || (/fumble/i.test(type) && !/\(own\)/i.test(type) && start && end && start !== end);
  // A muffed punt is a 'Punt Return' that leaves the kicking team with the ball.
  const muffed = /punt/i.test(type) && /\bmuff/i.test(p.text || '') && start && start === end;
  if (!picked && !lost && !muffed) return null;
  // "INTERCEPTED by A.Reese at NYG 37", "recovered by NU  #47 M.Kilbane at UVA00",
  // "RECOVERED by TEN-J.Franklin-Myers at IND 39" -> "A. Reese"
  const text = String(p.text || '').split(/\(Original Play:/i)[0].split(/play was REVERSED\./).pop();
  const by = [...text.matchAll(picked
    ? /intercepted by (?:#\d+ )?([A-Z][\w.'’ -]*?)(?= at | \(| \[|,|$)/gi
    : /recovered by (?:[A-Z]+-|[A-Z]+ +#\d+ )([A-Z][\w.'’ -]*?)(?= at | \(| \[|,|$)/gi)].pop();
  const who = by ? `${by[1].trim().replace(/^([A-Z][a-z]?)\.(?=\S)/, '$1. ')} ` : '';
  const what = picked ? 'interception' : 'fumble recovery';
  return { startId: start, endId: end, picked, text: who ? who + what : what[0].toUpperCase() + what.slice(1) };
}

/**
 * ESPN's game summary (~600 KB) boiled down to what the in-game panel shows,
 * on the sides `game` was saved with. null before kickoff: until then the
 * same fields hold season averages and season leaders. The feed is
 * undocumented, so each section is simply empty/null when it's missing.
 */
function normalizeGameStats(data, game) {
  const comp = data && data.header && data.header.competitions && data.header.competitions[0];
  const state = comp && comp.status && comp.status.type && comp.status.type.state;
  if (state !== 'in' && state !== 'post') return null;

  const competitors = comp.competitors || [];
  const espn = {
    home: competitors.find((c) => c.homeAway === 'home') || {},
    away: competitors.find((c) => c.homeAway === 'away') || {},
  };
  const abbr = (c) => c.team && c.team.abbreviation;
  // Same rule as alignToSavedSides: ESPN may have swapped a neutral site's sides.
  const flipped = game.home_team_abbr !== game.away_team_abbr
    && abbr(espn.home) === game.away_team_abbr && abbr(espn.away) === game.home_team_abbr;
  const ours = flipped ? { home: espn.away, away: espn.home } : espn;
  const idOf = (c) => String((c.team && c.team.id) || c.id || '');
  const sideOf = (team) => {
    const id = team && String(team.id || '');
    return !id ? null : id === idOf(ours.home) ? 'home' : id === idOf(ours.away) ? 'away' : null;
  };
  const bySide = (list) => {
    const out = {};
    for (const x of list || []) {
      const side = sideOf(x.team);
      if (side) out[side] = x;
    }
    return out;
  };
  const basketball = game.league === 'NCAAB';

  const line = (c) => (c.linescores || []).map((l) => Number(l.displayValue ?? l.value) || 0);
  const periods = { away: line(ours.away), home: line(ours.home) };
  // ESPN's team colors, 'rrggbb'; anything else is dropped.
  const hex = (v) => (/^[0-9a-f]{6}$/i.test(v || '') ? v.toLowerCase() : null);
  const colorsOf = (c) => ({ color: hex(c.team && c.team.color), alt: hex(c.team && c.team.alternateColor) });
  const total = (c) => (c.score == null || c.score === '' ? null : Number(c.score));

  const box = bySide(data.boxscore && data.boxscore.teams);
  const rawStat = (side, names) => {
    const list = (box[side] && box[side].statistics) || [];
    for (const name of names) {
      const hit = list.find((s) => s.name === name);
      if (hit) return hit.displayValue;
    }
    return null;
  };
  const stats = [];
  for (const [label, names, kind] of basketball ? BASKETBALL_STATS : FOOTBALL_STATS) {
    const a = readStat(rawStat('away', names), kind);
    const h = readStat(rawStat('home', names), kind);
    if (a && h) stats.push({ label, away: a.text, home: h.text, awayN: a.n, homeN: h.n, lowerWins: kind === 'low' });
  }

  const drives = data.drives || {};
  const allPlays = basketball ? data.plays || []
    : [...(drives.previous || []), drives.current].flatMap((d) => (d && d.plays) || []);
  const playAt = new Map(allPlays.map((p) => [String(p.id), p]));

  // The plays that turn a football game, in game clock order: scores, and
  // turnovers that weren't returned for one.
  const scores = basketball ? [] : data.scoringPlays || [];
  const scoreIds = new Set(scores.map((p) => String(p.id)));
  const turnovers = new Map();
  if (!basketball) {
    for (const [id, p] of playAt) {
      const turnover = !scoreIds.has(id) && turnoverOf(p);
      if (turnover) turnovers.set(p, turnover);
    }
  }
  const listOrder = new Map([...playAt.keys()].map((id, i) => [id, i]));
  const totalOf = (p) => (Number(p.awayScore) || 0) + (Number(p.homeScore) || 0);
  let lastTime = 0;
  const plays = [...scores, ...turnovers.keys()]
    .map((p) => {
      lastTime = gameTime(p.period && p.period.number, p.clock && p.clock.displayValue) ?? lastTime;
      return { p, time: lastTime, total: totalOf(p), made: scoreIds.has(String(p.id)), order: listOrder.get(String(p.id)) ?? 0 };
    })
    .sort((a, b) => byGameTime(a, b) || a.order - b.order)
    .map((x) => x.p);
  const otherSide = { home: 'away', away: 'home' };
  // Who came up with the ball: on a pick, whoever didn't start with it. A
  // fumble can be on a kick, where only the team that ends up with it is clear.
  const takenBy = (t) => (t.picked ? otherSide[sideOf({ id: t.startId })] : sideOf({ id: t.endId })) || null;
  const scoring = plays.map((p) => ({
    turnover: turnovers.has(p),
    tag: turnovers.has(p) ? (turnovers.get(p).picked ? 'INT' : 'FUM') : scoreTag(p),
    period: (p.period && p.period.number) || null,
    clock: (p.clock && p.clock.displayValue) || '',
    side: turnovers.has(p) ? takenBy(turnovers.get(p)) : sideOf(p.team),
    text: turnovers.has(p) ? turnovers.get(p).text : shortPlayText(p.text),
    away: flipped ? p.homeScore : p.awayScore,
    home: flipped ? p.awayScore : p.homeScore,
    point: null, // its place in winProb.points, set below
    swing: null, // how many points it moved the chance to win toward `side`, set below
  }));

  // Chance to win: [x, our home side's %, period, clock, away score, home
  // score] with x running 0-1 over the plays so far. Thinned out, but the
  // last point and every play in `scoring` are kept. ESPN lists some plays out of order,
  // more so during a game, so they're put in game clock order here. (Not by
  // their `wallclock`: ESPN restamps plays it edits, sometimes hours later.)
  let winProb = null;
  const listedWp = (data.winprobability || []).filter((w) => Number.isFinite(w.homeWinPercentage));
  if (listedWp.length > 1) {
    const last = listedWp.length - 1;
    // A play ESPN doesn't list keeps the one before's; the opening kickoff
    // often isn't listed, so the start takes the first one that is.
    const listed = listedWp.map((w) => playAt.get(String(w.playId)));
    let moment = [null, '', null, null];
    let time = 0;
    let total = 0;
    const timeline = [listed.find(Boolean), ...listed.slice(1)].map((p, i) => {
      if (p) {
        moment = [
          (p.period && p.period.number) || null,
          (p.clock && p.clock.displayValue) || '',
          (flipped ? p.homeScore : p.awayScore) ?? null,
          (flipped ? p.awayScore : p.homeScore) ?? null,
        ];
        time = gameTime(moment[0], moment[1]) ?? time;
        total = totalOf(p);
      }
      const made = Boolean(p) && scoreIds.has(String(listedWp[i].playId)); // unlisted: only its place in the list is known
      return { w: listedWp[i], moment, time, total, made };
    });
    // The newest play stays last whatever its clock says: it's the chance to
    // win now. If its clock is behind, it shows the latest one before it.
    const newest = timeline.pop();
    timeline.sort(byGameTime);
    const before = timeline[timeline.length - 1];
    if (newest.time < before.time) newest.moment = [...before.moment.slice(0, 2), ...newest.moment.slice(2)];
    timeline.push(newest);
    const wp = timeline.map((t) => t.w);
    const moments = timeline.map((t) => t.moment);
    const point = (i) => {
      const w = wp[i];
      const home = flipped ? 1 - w.homeWinPercentage - (w.tiePercentage || 0) : w.homeWinPercentage;
      return [Math.round((i / last) * 1000) / 1000, Math.round(home * 1000) / 10];
    };
    const at = new Map(wp.map((w, i) => [String(w.playId), i]));
    const scored = plays.map((p) => at.get(String(p.id))).filter((i) => i !== undefined);
    const step = Math.max(1, Math.ceil(wp.length / WIN_PROB_POINTS));
    const keep = new Set([last, ...scored]);
    for (let i = 0; i < last; i += step) keep.add(i);
    const kept = [...keep].sort((x, y) => x - y);
    winProb = { points: kept.map((i) => [...point(i), ...moments[i]]), scores: scored.map(point) }; // `scores`: only for pages opened before `scoring` had `point`
    plays.forEach((p, n) => {
      const i = at.get(String(p.id));
      if (i === undefined) return;
      const s = scoring[n];
      s.point = kept.indexOf(i);
      if (i > 0 && s.side) s.swing = Math.round((point(i)[1] - point(i - 1)[1]) * (s.side === 'home' ? 1 : -1));
    });
  }

  const leadersBySide = bySide(data.leaders);
  const leaderOf = (side, name) => {
    const cat = ((leadersBySide[side] && leadersBySide[side].leaders) || []).find((c) => c.name === name);
    const top = cat && cat.leaders && cat.leaders[0];
    if (!top || !top.athlete) return null;
    const value = top.mainStat && top.mainStat.value != null ? top.mainStat.value : top.value;
    return {
      name: top.athlete.shortName || top.athlete.displayName || '',
      value: value == null ? '' : String(value),
      detail: top.summary || '',
    };
  };
  const leaders = (basketball ? BASKETBALL_LEADERS : FOOTBALL_LEADERS)
    .map(([label, name]) => ({ label, away: leaderOf('away', name), home: leaderOf('home', name) }))
    .filter((l) => l.away || l.home);

  const leadChanges = basketball ? readStat(rawStat('home', ['leadChanges']), 'num') : null;
  return {
    state,
    periods,
    score: { away: total(ours.away), home: total(ours.home) },
    colors: { away: colorsOf(ours.away), home: colorsOf(ours.home) },
    stats,
    scoring,
    leadChanges: leadChanges ? leadChanges.n : null,
    winProb,
    leaders,
  };
}

// One game's in-game stats, live or final (null before kickoff).
async function fetchGameStats(game) {
  const url = `${ESPN_API_BASE}/apis/site/v2/sports/${LEAGUE_PATHS[game.league]}/summary?event=${encodeURIComponent(game.espn_event_id)}`;
  const data = await fetchJson(url, `game stats ${game.espn_event_id}`, { signal: AbortSignal.timeout(10000) });
  return normalizeGameStats(data, game);
}

module.exports = {
  shortPlayText,
  fetchGameStats,
  normalizeGameStats,
  fetchTeams,
  alignToSavedSides,
  fetchScoreboard,
  fetchCurrentWeek,
  fetchTeamSchedule,
  fetchNcaabConferences,
  fetchWeekNames,
  weekText,
  normalizeEvent,
  ncaabSeasonYearFor,
  ncaabWeekFor,
};
