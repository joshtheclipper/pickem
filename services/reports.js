// Weekly reports: the commissioner's write-up of the week, shown to players
// as a pop-up, in the Leaderboard's Reports view, and announced by push.
//
// A report is a list of blocks, in the order the commissioner arranged them:
//   text       { heading, body }       body is plain text; **bold**, *italic*
//   standings  { scope, rows }         auto: standings with places moved
//                                      since the last report (`move`)
//   islands    { items }               auto: lone picks in the report's week
//   highlights { items }               auto: top scorer, climber/faller,
//                                      streaks, last place
//   props_up   { user_ids, message }   whose turn it is to send in a prop
//   image      { image_id, caption }   a photo or GIF (report_images)
// Every block can be hidden ({ hidden: true }). Island and highlight items
// each have `include` (the commissioner's tick) and can have their text
// rewritten (`edited`, so a refresh keeps it).
//
// The auto blocks are refreshed when the commissioner opens a draft or taps
// Refresh, and when a scheduled report publishes itself. A refresh keeps
// the commissioner's choices: ticks, rewritten lines, the standings' scope.

const db = require('../db/db');
const { leaderboard, toMs } = require('./standings');
const push = require('./push');

const EMOJIS = ['🔥', '😂', '🥶', '👀', '💀', '🐐'];
const TYPES = ['text', 'standings', 'islands', 'highlights', 'props_up', 'image'];
const AUTO = ['standings', 'islands', 'highlights'];
const SCOPES = ['overall', 'NFL', 'NCAAF', 'NCAAB'];
// A pick is an island when its player was the only one on that side, out
// of at least this many players who picked the game or prop.
const ISLAND_MIN_PICKERS = 3;
// The newest report pops up for a player who hasn't seen it, for this long
// after it's published.
const POPUP_DAYS = 10;
const MAX_BLOCKS = 40;
const DEFAULT_PROPS_MESSAGE = 'you’re up for a prop pick! 🔥';

const newBlockId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const ordinal = (n) => {
  const t = n % 100;
  return `${n}${t >= 11 && t <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'}`;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const names = (list) =>
  list.length <= 2 ? list.join(' & ') : `${list.slice(0, -1).join(', ')} & ${list[list.length - 1]}`;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// ---------- The week a report covers ----------

// Overall calendar weeks (Tue-Tue, like the Leaderboard's "By week") that
// have graded picks this season, oldest first: [{ week, start, end }].
function periods() {
  return leaderboard().weeks;
}

// A new report covers the latest week that's over, or failing that the
// latest one with anything graded.
function defaultPeriod(list = periods()) {
  const done = list.filter((w) => w.end <= Date.now());
  return done[done.length - 1] || list[list.length - 1] || null;
}

// "Week 16 · Dec 15–21". The week starts early Tuesday morning US time and
// runs through Monday night, so it's labelled Tuesday to Monday.
function periodLabel(p) {
  if (!p) return '';
  const fmt = (ms, opts) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', ...opts }).format(new Date(ms));
  const first = p.start + 60 * 60 * 1000; // past midnight Eastern
  const last = p.end - 12 * 60 * 60 * 1000; // Monday
  const sameMonth = fmt(first, { month: 'short' }) === fmt(last, { month: 'short' });
  const dates = `${fmt(first, { month: 'short', day: 'numeric' })}–${fmt(last, sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' })}`;
  return `Week ${p.week} · ${dates}`;
}

const inPeriod = (p, ms) => !!p && ms >= p.start && ms < p.end;

// ---------- Auto blocks ----------

// The latest published report other than `exceptId`, published before
// `before` (datetime('now') text) when given.
function previousReport(exceptId, before) {
  return db
    .prepare(
      `SELECT * FROM weekly_reports
       WHERE status = 'published' AND id != ? ${before ? 'AND published_at < ?' : ''}
       ORDER BY published_at DESC, id DESC LIMIT 1`
    )
    .get(...(before ? [exceptId || 0, before] : [exceptId || 0]));
}

// Standings now, with each player's places moved since the previous
// report's standings in the same scope; with no such report, since the
// week before (the Leaderboard's own arrows).
function buildStandings(scope, report) {
  const lb = leaderboard(scope === 'overall' ? {} : { league: scope });
  const rows = lb.leaderboard;
  const lead = rows.length ? rows[0].total_points : 0;

  let prevRanks = null;
  const prev = previousReport(report && report.id, report && report.status === 'published' ? report.published_at : null);
  if (prev) {
    const block = JSON.parse(prev.blocks).find((b) => b.type === 'standings' && b.data.scope === scope);
    if (block && block.data.rows.length) prevRanks = new Map(block.data.rows.map((r) => [r.user_id, r.rank]));
  }

  return rows.map((r, i) => {
    let move = r.movement;
    if (prevRanks) move = prevRanks.has(r.user_id) ? prevRanks.get(r.user_id) - (i + 1) : null;
    return {
      user_id: r.user_id,
      username: r.username,
      avatar_v: r.avatar_v,
      rank: i + 1,
      points: r.total_points,
      back: lead - r.total_points,
      correct: r.correct_picks,
      graded: r.graded_picks,
      move,
      streak: r.streak,
    };
  });
}

// NFL teams go by nickname ("Packers"); college teams by abbreviation,
// since their full names can't be split into school and mascot reliably.
function teamName(g, side) {
  const full = g[`${side}_team`] || '';
  return g.league === 'NFL' && full ? full.split(' ').pop() : g[`${side}_team_abbr`];
}
const lineText = (n) => `${n > 0 ? '+' : ''}${n}`;
const resultOf = (isCorrect) => (isCorrect === 1 ? 'won' : isCorrect === 0 ? 'lost' : null);

// Every lone pick in the report's week, oldest first.
function buildIslands(period) {
  if (!period) return [];
  const items = [];
  const lone = (rows, sideOf) => {
    if (rows.length < ISLAND_MIN_PICKERS) return [];
    const count = new Map();
    for (const r of rows) count.set(sideOf(r), (count.get(sideOf(r)) || 0) + 1);
    return rows.filter((r) => count.get(sideOf(r)) === 1).map((r) => ({ ...r, against: rows.length - 1 }));
  };

  const games = db
    .prepare(
      `SELECT id, league, start_time, home_team, home_team_abbr, away_team, away_team_abbr
       FROM games WHERE included = 1`
    )
    .all()
    .filter((g) => inPeriod(period, toMs(g.start_time)));
  const gamePicks = db.prepare('SELECT user_id, pick, is_correct FROM picks WHERE game_id = ?');
  for (const g of games) {
    for (const r of lone(gamePicks.all(g.id), (r) => r.pick)) {
      const other = r.pick === 'home' ? 'away' : 'home';
      items.push({
        key: `g${g.id}:${r.user_id}`,
        at: toMs(g.start_time),
        user_id: r.user_id,
        label: `${teamName(g, r.pick)} over ${teamName(g, other)}`,
        result: resultOf(r.is_correct),
        against: r.against,
      });
    }
  }

  const props = db
    .prepare(
      `SELECT pr.id, pr.kind, pr.question, pr.home_line, pr.locks_at, pr.created_at,
         g.league, g.home_team, g.home_team_abbr, g.away_team, g.away_team_abbr
       FROM props pr LEFT JOIN games g ON g.id = pr.game_id
       WHERE pr.included = 1`
    )
    .all()
    .filter((p) => inPeriod(period, toMs(p.locks_at || p.created_at)));
  const propPicks = db.prepare('SELECT user_id, answer, is_correct FROM prop_picks WHERE prop_id = ?');
  for (const p of props) {
    for (const r of lone(propPicks.all(p.id), (r) => r.answer)) {
      let label;
      if (p.kind === 'spread' && p.home_team) {
        const line = r.answer === 'home' ? p.home_line : -p.home_line;
        label = `${teamName(p, r.answer)} ${lineText(line)}`;
      } else {
        label = `${r.answer === 'yes' ? 'Yes' : 'No'}: ${clip(p.question, 60)}`;
      }
      items.push({
        key: `p${p.id}:${r.user_id}`,
        at: toMs(p.locks_at || p.created_at),
        user_id: r.user_id,
        label,
        result: resultOf(r.is_correct),
        against: r.against,
      });
    }
  }

  return items.sort((a, b) => a.at - b.at).map(({ at, ...it }) => ({ ...it, include: true }));
}

// Points, right picks and graded picks per player in the report's week.
function periodScores(period) {
  const scores = new Map();
  if (!period) return scores;
  const rows = db
    .prepare(
      `SELECT p.user_id, p.is_correct, g.points, g.start_time AS t
       FROM picks p JOIN games g ON g.id = p.game_id
       WHERE p.is_correct IS NOT NULL AND g.included = 1
       UNION ALL
       SELECT pp.user_id, pp.is_correct, pr.points, COALESCE(pr.locks_at, pr.created_at) AS t
       FROM prop_picks pp JOIN props pr ON pr.id = pp.prop_id
       WHERE pp.is_correct IS NOT NULL AND pr.included = 1`
    )
    .all();
  for (const r of rows) {
    if (!inPeriod(period, toMs(r.t))) continue;
    const s = scores.get(r.user_id) || { points: 0, correct: 0, graded: 0 };
    s.graded += 1;
    if (r.is_correct === 1) {
      s.correct += 1;
      s.points += r.points;
    }
    scores.set(r.user_id, s);
  }
  return scores;
}

// One-line talking points. `rows` is the standings block's rows (for the
// moves and streaks); `people` maps user_id -> username.
function buildHighlights(period, rows, people) {
  const items = [];
  const name = (id) => people.get(id) || 'Someone';
  const add = (kind, userIds, text, extra = {}) =>
    items.push({ key: `${kind}:${userIds.join(',')}`, kind, user_ids: userIds, text, include: true, ...extra });

  const scores = [...periodScores(period).entries()].filter(([, s]) => s.graded > 0);
  if (scores.length) {
    scores.sort(([, a], [, b]) => b.points - a.points || b.correct - a.correct);
    const top = scores[0][1];
    if (top.points > 0) {
      const tied = scores.filter(([, s]) => s.points === top.points && s.correct === top.correct).map(([id]) => id);
      add('top_scorer', tied, `${names(tied.map(name))} won the week with ${plural(top.points, 'pt')} (${top.correct}/${top.graded})`, {
        stat: `${top.points}`,
        stat_label: 'pts',
      });
    }
  }

  const moved = rows.filter((r) => r.move);
  const best = Math.max(0, ...moved.map((r) => r.move));
  if (best > 0) {
    const up = moved.filter((r) => r.move === best);
    add('climber', up.map((r) => r.user_id), `${names(up.map((r) => r.username))} climbed ${plural(best, 'spot')} to ${ordinal(up[0].rank)}`, {
      stat: `▲${best}`,
    });
  }
  const worst = Math.min(0, ...moved.map((r) => r.move));
  if (worst < 0) {
    const down = moved.filter((r) => r.move === worst);
    add('faller', down.map((r) => r.user_id), `${names(down.map((r) => r.username))} slid ${plural(-worst, 'spot')} to ${ordinal(down[0].rank)}`, {
      stat: `▼${-worst}`,
    });
  }

  for (const r of rows) {
    if (!r.streak) continue;
    const hot = r.streak.type === 'hot';
    add(hot ? 'hot' : 'cold', [r.user_id], hot
      ? `${r.username} is on fire: ${r.streak.count} straight right 🔥`
      : `${r.username} has gone ice cold: ${r.streak.count} straight wrong 🥶`, { stat: `${r.streak.count}` });
  }

  // Last place, as the Leaderboard marks it: with 4+ players, not when
  // everyone's level.
  const graded = rows.filter((r) => r.graded > 0);
  if (graded.length >= 4 && graded[0].points !== graded[graded.length - 1].points) {
    const min = graded[graded.length - 1].points;
    const last = graded.filter((r) => r.points === min);
    const above = graded[graded.length - last.length - 1];
    add('last', last.map((r) => r.user_id), `${names(last.map((r) => r.username))} ${last.length > 1 ? 'share' : 'holds down'} last place, ${above.points - min} back of ${ordinal(above.rank)}`);
  }
  return items;
}

// Fresh items, keeping the commissioner's tick and rewritten text for any
// item that was already there.
function mergeItems(fresh, old, textField) {
  const prev = new Map((old || []).map((it) => [it.key, it]));
  return fresh.map((it) => {
    const o = prev.get(it.key);
    if (!o) return it;
    return { ...it, include: o.include !== false, ...(o.edited ? { [textField]: o[textField], edited: true } : {}) };
  });
}

function peopleMap() {
  return new Map(db.prepare('SELECT id, username FROM users').all().map((u) => [u.id, u.username]));
}

// Re-pulls the auto blocks' data (all of them, or just `onlyId`). Returns
// the new blocks; doesn't save.
function refreshBlocks(report, blocks, onlyId = null) {
  const period = report.period_start
    ? { week: report.period_week, start: report.period_start, end: report.period_end }
    : null;
  const people = peopleMap();
  const standingsCache = new Map();
  const standingsFor = (scope) => {
    if (!standingsCache.has(scope)) standingsCache.set(scope, buildStandings(scope, report));
    return standingsCache.get(scope);
  };
  // Highlights follow the report's standings (its scope), else Overall.
  const mainScope = (blocks.find((b) => b.type === 'standings') || { data: { scope: 'overall' } }).data.scope;

  return blocks.map((b) => {
    if (!AUTO.includes(b.type) || (onlyId && b.id !== onlyId)) return b;
    if (b.type === 'standings') return { ...b, data: { scope: b.data.scope, rows: standingsFor(b.data.scope) } };
    if (b.type === 'islands') return { ...b, data: { items: mergeItems(buildIslands(period), b.data.items, 'label') } };
    return { ...b, data: { items: mergeItems(buildHighlights(period, standingsFor(mainScope), people), b.data.items, 'text') } };
  });
}

// ---------- Reading and writing reports ----------

const getRow = (id) => db.prepare('SELECT * FROM weekly_reports WHERE id = ?').get(id);

function saveBlocks(id, blocks, extra = {}) {
  const sets = ['blocks = ?', "updated_at = datetime('now')"];
  const params = [JSON.stringify(blocks)];
  for (const [k, v] of Object.entries(extra)) {
    sets.push(`${k} = ?`);
    params.push(v);
  }
  db.prepare(`UPDATE weekly_reports SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
}

function createDraft(authorId) {
  const period = defaultPeriod();
  const block = (type, data) => ({ id: newBlockId(), type, hidden: false, data });
  const blocks = [
    block('text', { heading: '', body: '' }),
    block('standings', { scope: 'overall', rows: [] }),
    block('islands', { items: [] }),
    block('highlights', { items: [] }),
    block('props_up', { user_ids: [], message: DEFAULT_PROPS_MESSAGE }),
    block('text', { heading: 'Up next', body: '' }),
  ];
  const info = db
    .prepare(
      `INSERT INTO weekly_reports (title, subtitle, period_start, period_end, period_week, blocks, author_id)
       VALUES ('Weekly Report', ?, ?, ?, ?, '[]', ?)`
    )
    .run(periodLabel(period), period ? period.start : null, period ? period.end : null, period ? period.week : null, authorId);
  const report = getRow(info.lastInsertRowid);
  saveBlocks(report.id, refreshBlocks(report, blocks));
  return getRow(report.id);
}

// Moves a draft to another week (`week` as in periods()). Its auto blocks
// are rebuilt for that week; the subtitle follows if it still showed the
// old week.
function setPeriod(id, week) {
  const report = getRow(id);
  const period = periods().find((p) => p.week === week);
  if (!period) throw httpError(400, 'No graded picks that week');
  const oldLabel = periodLabel(report.period_start ? { week: report.period_week, start: report.period_start, end: report.period_end } : null);
  const subtitle = !report.subtitle || report.subtitle === oldLabel ? periodLabel(period) : report.subtitle;
  const moved = { ...report, period_start: period.start, period_end: period.end, period_week: period.week };
  // Ticks and rewrites belong to the old week's items, so start clean.
  const blocks = JSON.parse(report.blocks).map((b) => (b.type === 'islands' || b.type === 'highlights' ? { ...b, data: { items: [] } } : b));
  saveBlocks(id, refreshBlocks(moved, blocks), {
    period_start: period.start,
    period_end: period.end,
    period_week: period.week,
    subtitle,
  });
  return getRow(id);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// Checks the commissioner's blocks. Auto blocks' numbers are never taken
// from the browser: only their editable parts (scope, ticks, rewritten
// lines) are, on top of what's stored.
function cleanBlocks(input, stored) {
  if (!Array.isArray(input)) throw httpError(400, 'blocks must be a list');
  if (input.length > MAX_BLOCKS) throw httpError(400, `A report can have at most ${MAX_BLOCKS} sections`);
  const storedById = new Map(stored.map((b) => [b.id, b]));
  const userIds = new Set(db.prepare('SELECT id FROM users').all().map((u) => u.id));
  const imageExists = db.prepare('SELECT 1 FROM report_images WHERE id = ?');
  const seen = new Set();

  return input.map((b) => {
    if (!b || !TYPES.includes(b.type)) throw httpError(400, 'Unknown section type');
    let id = typeof b.id === 'string' && /^[\w-]{1,40}$/.test(b.id) ? b.id : newBlockId();
    if (seen.has(id)) id = newBlockId();
    seen.add(id);
    const d = b.data || {};
    const old = storedById.get(id);
    const prev = old && old.type === b.type ? old.data : null;
    let data;
    switch (b.type) {
      case 'text':
        data = { heading: str(d.heading, 120), body: str(d.body, 6000) };
        break;
      case 'standings': {
        const scope = SCOPES.includes(d.scope) ? d.scope : 'overall';
        data = { scope, rows: prev && prev.scope === scope ? prev.rows : null };
        break;
      }
      case 'islands':
      case 'highlights': {
        const field = b.type === 'islands' ? 'label' : 'text';
        const edits = new Map((Array.isArray(d.items) ? d.items : []).filter((it) => it && typeof it.key === 'string').map((it) => [it.key, it]));
        data = {
          items: (prev ? prev.items : []).map((it) => {
            const e = edits.get(it.key);
            if (!e) return it;
            const text = str(e[field], 200).trim();
            const edited = !!e.edited && !!text;
            return { ...it, include: e.include !== false, [field]: edited ? text : it[field], edited };
          }),
        };
        // A rewritten line that's been put back to the original isn't edited.
        if (prev) {
          const orig = new Map(prev.items.map((it) => [it.key, it]));
          data.items = data.items.map((it) => (it.edited && orig.get(it.key) && !orig.get(it.key).edited && orig.get(it.key)[field] === it[field] ? { ...it, edited: false } : it));
        }
        break;
      }
      case 'props_up':
        data = {
          user_ids: [...new Set((Array.isArray(d.user_ids) ? d.user_ids : []).map(Number).filter((n) => userIds.has(n)))].slice(0, 20),
          message: str(d.message, 200),
        };
        break;
      case 'image': {
        const imageId = Number(d.image_id);
        data = { image_id: imageExists.get(imageId) ? imageId : null, caption: str(d.caption, 200) };
        break;
      }
      default:
        break;
    }
    return { id, type: b.type, hidden: !!b.hidden, data };
  });
}

// PUT from the editor: title, subtitle and blocks. A new auto block (or a
// standings block switched to another scope) gets its data filled in here.
function update(id, { title, subtitle, blocks }) {
  const report = getRow(id);
  if (!report) throw httpError(404, 'No such report');
  const stored = JSON.parse(report.blocks);
  let next = cleanBlocks(blocks, stored);
  const needsFill = next.filter((b) => (b.type === 'standings' && !b.data.rows) || (AUTO.includes(b.type) && !stored.some((s) => s.id === b.id)));
  for (const b of needsFill) {
    if (b.type === 'standings' && !b.data.rows) b.data.rows = [];
    next = refreshBlocks(report, next, b.id);
  }
  const extra = {
    title: str(title, 80).trim() || 'Weekly Report',
    subtitle: str(subtitle, 120).trim(),
  };
  if (report.status === 'published') extra.edited_at = new Date().toISOString().slice(0, 19).replace('T', ' ');
  saveBlocks(id, next, extra);
  return getRow(id);
}

function refresh(id, blockId = null) {
  const report = getRow(id);
  if (!report) throw httpError(404, 'No such report');
  saveBlocks(id, refreshBlocks(report, JSON.parse(report.blocks), blockId));
  return getRow(id);
}

// ---------- Publishing ----------

// First line of the first text written, for the push and the archive list.
function excerpt(blocks) {
  for (const b of blocks) {
    if (b.hidden || b.type !== 'text' || !b.data.body.trim()) continue;
    const line = b.data.body.trim().split('\n')[0].replace(/\*\*|\*/g, '').replace(/\s+/g, ' ');
    return clip(line, 140);
  }
  return '';
}

// Players a publish will notify: notify_report on, at least one device,
// not the commissioner who wrote it.
function audienceCount(authorId) {
  if (!push.enabled) return 0;
  return db
    .prepare(
      `SELECT COUNT(DISTINCT u.id) AS n FROM users u JOIN push_subscriptions ps ON ps.user_id = u.id
       WHERE u.notify_report = 1 AND u.id != ?`
    )
    .get(authorId || 0).n;
}

// Goes live now. With `refreshFirst` (a scheduled report, written ahead of
// time) its numbers are brought up to date first. The push goes out once
// in the report's life: unpublishing and publishing again doesn't resend.
function publishNow(id, { refreshFirst = false } = {}) {
  const report = getRow(id);
  if (!report) throw httpError(404, 'No such report');
  if (report.status === 'published') return report;
  const blocks = refreshFirst ? refreshBlocks(report, JSON.parse(report.blocks)) : JSON.parse(report.blocks);
  saveBlocks(id, blocks, { status: 'published', publish_at: null, published_at: new Date().toISOString().slice(0, 19).replace('T', ' '), edited_at: null });
  const claimed = db.prepare('UPDATE weekly_reports SET notified = 1 WHERE id = ? AND notified = 0').run(id).changes;
  if (claimed) {
    const r = getRow(id);
    push
      .notifyReportPublished({
        id,
        authorId: r.author_id,
        title: `‼️ ${r.title}`,
        body: excerpt(blocks) || `${r.subtitle ? `${r.subtitle}. ` : ''}Tap to read it.`,
      })
      .then((res) => console.log(`[reports] Report ${id} published, ${res.sent || 0} pushes sent`))
      .catch((err) => console.error('[reports] Push failed:', err.message));
  }
  return getRow(id);
}

// at: an ISO time. In the past (or now), publishes straight away.
function schedule(id, at) {
  const report = getRow(id);
  if (!report) throw httpError(404, 'No such report');
  if (report.status === 'published') throw httpError(400, 'Already published');
  const ms = new Date(at).getTime();
  if (Number.isNaN(ms)) throw httpError(400, 'Bad publish time');
  if (ms > Date.now() + 60 * 24 * 60 * 60 * 1000) throw httpError(400, 'Pick a time within the next 60 days');
  if (ms <= Date.now()) return publishNow(id);
  db.prepare("UPDATE weekly_reports SET status = 'scheduled', publish_at = ?, updated_at = datetime('now') WHERE id = ?").run(new Date(ms).toISOString(), id);
  return getRow(id);
}

// Back to a draft: from scheduled, or taken down after publishing.
function unpublish(id) {
  const report = getRow(id);
  if (!report) throw httpError(404, 'No such report');
  db.prepare("UPDATE weekly_reports SET status = 'draft', publish_at = NULL, published_at = NULL, edited_at = NULL, updated_at = datetime('now') WHERE id = ?").run(id);
  return getRow(id);
}

function remove(id) {
  db.prepare('DELETE FROM weekly_reports WHERE id = ?').run(id);
  sweepImages();
}

// Images no report uses any more. Only ones over a day old, so a photo
// uploaded into an editor that's still open isn't swept from under it.
function sweepImages() {
  const used = new Set();
  for (const r of db.prepare('SELECT blocks FROM weekly_reports').all()) {
    for (const b of JSON.parse(r.blocks)) if (b.type === 'image' && b.data.image_id) used.add(b.data.image_id);
  }
  const old = db.prepare("SELECT id FROM report_images WHERE created_at < datetime('now', '-1 day')").all();
  const del = db.prepare('DELETE FROM report_images WHERE id = ?');
  for (const img of old) if (!used.has(img.id)) del.run(img.id);
}

// Every minute (server.js): publish scheduled reports that are due.
function tick() {
  const due = db
    .prepare("SELECT id, publish_at FROM weekly_reports WHERE status = 'scheduled'")
    .all()
    .filter((r) => toMs(r.publish_at) <= Date.now());
  for (const r of due) {
    try {
      publishNow(r.id, { refreshFirst: true });
    } catch (err) {
      console.error(`[reports] Scheduled publish of report ${r.id} failed:`, err.message);
    }
  }
}

// ---------- What the pages get ----------

function reactionsFor(reportId, userId) {
  const rows = db
    .prepare(
      `SELECT r.emoji, r.user_id, u.username FROM report_reactions r JOIN users u ON u.id = r.user_id
       WHERE r.report_id = ? ORDER BY r.created_at, r.id`
    )
    .all(reportId);
  return EMOJIS.map((emoji) => {
    const mine = rows.filter((r) => r.emoji === emoji);
    return { emoji, count: mine.length, mine: mine.some((r) => r.user_id === userId), names: mine.map((r) => r.username) };
  });
}

function toggleReaction(reportId, userId, emoji) {
  if (!EMOJIS.includes(emoji)) throw httpError(400, 'Unknown reaction');
  const report = getRow(reportId);
  if (!report || report.status !== 'published') throw httpError(404, 'No such report');
  const del = db.prepare('DELETE FROM report_reactions WHERE report_id = ? AND user_id = ? AND emoji = ?').run(reportId, userId, emoji);
  if (!del.changes) db.prepare('INSERT INTO report_reactions (report_id, user_id, emoji) VALUES (?, ?, ?)').run(reportId, userId, emoji);
  return reactionsFor(reportId, userId);
}

// Its place in the run of published reports (#1 is the first ever); a
// draft gets the number it would have if it published now.
function numberOf(report) {
  if (report.status === 'published') {
    return db.prepare("SELECT COUNT(*) AS n FROM weekly_reports WHERE status = 'published' AND (published_at < ? OR (published_at = ? AND id <= ?))").get(report.published_at, report.published_at, report.id).n;
  }
  return db.prepare("SELECT COUNT(*) AS n FROM weekly_reports WHERE status = 'published'").get().n + 1;
}

function people() {
  const out = {};
  for (const u of db.prepare('SELECT u.id, u.username, a.updated_at AS avatar_v FROM users u LEFT JOIN user_avatars a ON a.user_id = u.id').all()) {
    out[u.id] = { user_id: u.id, username: u.username, avatar_v: u.avatar_v };
  }
  return out;
}

// image_id -> { width, height } for the report's images.
function imageSizes(blocks) {
  const ids = blocks.filter((b) => b.type === 'image' && b.data.image_id).map((b) => b.data.image_id);
  if (!ids.length) return {};
  const rows = db.prepare(`SELECT id, width, height FROM report_images WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return Object.fromEntries(rows.map((r) => [r.id, { width: r.width, height: r.height }]));
}

// A report as the pages draw it (public/js/report-view.js). Players never
// get hidden blocks or unticked items; the commissioner's editor gets
// everything, plus the weeks it can cover and who a publish would notify.
function present(report, { userId, admin = false } = {}) {
  let blocks = JSON.parse(report.blocks);
  if (!admin) {
    blocks = blocks
      .filter((b) => !b.hidden)
      .map((b) => (b.type === 'islands' || b.type === 'highlights' ? { ...b, data: { items: b.data.items.filter((it) => it.include !== false) } } : b));
  }
  const out = {
    id: report.id,
    status: report.status,
    number: numberOf(report),
    title: report.title,
    subtitle: report.subtitle,
    period_week: report.period_week,
    blocks,
    author_id: report.author_id,
    publish_at: report.publish_at,
    published_at: report.published_at,
    edited_at: report.edited_at,
    updated_at: report.updated_at,
    people: people(),
    images: imageSizes(blocks),
    reactions: report.status === 'published' ? reactionsFor(report.id, userId) : EMOJIS.map((emoji) => ({ emoji, count: 0, mine: false, names: [] })),
  };
  if (admin) {
    out.periods = periods().map((p) => ({ week: p.week, label: periodLabel(p) }));
    out.audience = audienceCount(report.author_id);
    out.push_enabled = push.enabled;
  }
  return out;
}

// The archive list: published reports, newest first.
function listPublished(userId) {
  return db
    .prepare("SELECT * FROM weekly_reports WHERE status = 'published' ORDER BY published_at DESC, id DESC")
    .all()
    .map((r) => {
      const reactions = reactionsFor(r.id, userId).filter((x) => x.count > 0);
      return {
        id: r.id,
        number: numberOf(r),
        title: r.title,
        subtitle: r.subtitle,
        published_at: r.published_at,
        excerpt: excerpt(JSON.parse(r.blocks)),
        author_id: r.author_id,
        reactions: reactions.map(({ emoji, count }) => ({ emoji, count })),
      };
    });
}

// The commissioner's list: everything, drafts and scheduled first.
function listAll() {
  return db
    .prepare(
      `SELECT * FROM weekly_reports
       ORDER BY CASE status WHEN 'draft' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END, COALESCE(published_at, updated_at) DESC, id DESC`
    )
    .all()
    .map((r) => ({
      id: r.id,
      status: r.status,
      number: numberOf(r),
      title: r.title,
      subtitle: r.subtitle,
      publish_at: r.publish_at,
      published_at: r.published_at,
      updated_at: r.updated_at,
      excerpt: excerpt(JSON.parse(r.blocks)),
      reactions: r.status === 'published' ? reactionsFor(r.id, null).reduce((n, x) => n + x.count, 0) : 0,
    }));
}

// For /api/auth/me: the newest report, if this player should get it as a
// pop-up (hasn't closed it yet, didn't write it, and it's recent).
function unseenFor(user) {
  const latest = db
    .prepare(
      `SELECT id, author_id FROM weekly_reports
       WHERE status = 'published' AND published_at >= datetime('now', ?)
       ORDER BY published_at DESC, id DESC LIMIT 1`
    )
    .get(`-${POPUP_DAYS} days`);
  if (!latest || latest.id === user.report_seen || latest.author_id === user.id) return null;
  return latest.id;
}

function markSeen(userId, reportId) {
  db.prepare('UPDATE users SET report_seen = ? WHERE id = ?').run(reportId, userId);
}

module.exports = {
  EMOJIS,
  getRow,
  createDraft,
  setPeriod,
  update,
  refresh,
  publishNow,
  schedule,
  unpublish,
  remove,
  tick,
  present,
  listPublished,
  listAll,
  toggleReaction,
  unseenFor,
  markSeen,
  httpError,
};
