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

async function fetchJson(url, what) {
  const res = await fetch(url);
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

/**
 * Fetch the scoreboard for a given league/week/year.
 * league: 'NFL' | 'NCAAF'
 * week: integer (regular season week number)
 * year: integer (season year, e.g. 2026)
 * seasontype: 1=preseason, 2=regular season, 3=postseason
 */
async function fetchScoreboard(league, week, year, seasontype = 2) {
  const path = LEAGUE_PATHS[league];
  if (!path) throw new Error(`Unknown league: ${league}`);
  if (league === 'NCAAB') return fetchNcaabWeek(Number(week), Number(year));

  const params = new URLSearchParams({
    week: String(week),
    seasontype: String(seasontype),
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
 * Returns { week, seasontype, year }. `week` is null if ESPN's answer isn't
 * a regular-season week (preseason / postseason / off-season), so callers
 * can fall back to their own estimate rather than showing a bogus number.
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
  // ESPN happens to flip data.week.number. (NFL ships this shape; college
  // football's calendar is a flat date list with no per-week entries, so it
  // falls through to data.week.number below.)
  const now = Date.now();
  const calWeek = regularSeasonWeekFromCalendar(data.leagues && data.leagues[0] && data.leagues[0].calendar, now);
  if (calWeek) return { week: calWeek, seasontype: 2, year };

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
  const down_distance = (sit && sit.downDistanceText) || null;
  const down_distance_short = (sit && sit.shortDownDistanceText) || null;
  const red_zone = sit && sit.isRedZone ? 1 : 0;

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

module.exports = {
  fetchScoreboard,
  fetchCurrentWeek,
  fetchTeamSchedule,
  fetchNcaabConferences,
  normalizeEvent,
  ncaabSeasonYearFor,
  ncaabWeekFor,
};
