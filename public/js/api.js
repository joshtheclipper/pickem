const api = {
  async _req(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* no body */ }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data; // the whole error body, e.g. { needs_force: true }
      throw err;
    }
    return data;
  },
  get(url) { return this._req('GET', url); },
  post(url, body) { return this._req('POST', url, body); },
  put(url, body) { return this._req('PUT', url, body); },
  del(url, body) { return this._req('DELETE', url, body); },
};

async function requireLogin() {
  let user;
  try {
    ({ user } = await api.get('/api/auth/me'));
  } catch (e) {
    window.location.href = '/login.html';
    return null;
  }
  if (window.pickemNav) window.pickemNav.setAdmin(!!user.is_admin);
  // The account's saved color mode wins over this device's cached one.
  if (window.pickemTheme && user.theme && user.theme !== window.pickemTheme.pref) {
    window.pickemTheme.set(user.theme);
  }
  return user;
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// A player's profile photo, or their initials when they haven't set one.
// `u` needs user_id, username and avatar_v (the photo version, null = none).
function avatarHtml(u, size = 32, extraClass = '') {
  const dim = `width:${size}px;height:${size}px`;
  if (u.avatar_v) {
    return `<img class="avatar ${extraClass}" src="/api/avatars/${u.user_id}?v=${u.avatar_v}" alt="" style="${dim}" loading="lazy">`;
  }
  const letters = (String(u.username || '?').match(/[\p{L}\p{N}]/gu) || ['?']).slice(0, 2).join('').toUpperCase();
  return `<span class="avatar avatar-ini ${extraClass}" style="${dim};font-size:${Math.round(size * 0.36)}px" aria-hidden="true">${escapeHtml(letters)}</span>`;
}

// --- "Admin-edited" badge + timestamp popover ---
// editedAt is the raw admin_edited_at column: UTC in SQLite's
// "YYYY-MM-DD HH:MM:SS" form, or null for overrides made before the
// timestamp was tracked.
function parseDbUtc(s) {
  return s ? new Date(s.replace(' ', 'T') + 'Z') : null;
}

function formatAdminEdit(editedAt) {
  const d = parseDbUtc(editedAt);
  if (!d || isNaN(d)) return { when: 'Time not recorded', rel: '' };
  const when = d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  let rel;
  if (mins < 1) rel = 'just now';
  else if (mins < 60) rel = `${mins} min ago`;
  else if (mins < 60 * 24) { const h = Math.round(mins / 60); rel = `${h} hour${h === 1 ? '' : 's'} ago`; }
  else { const days = Math.round(mins / (60 * 24)); rel = `${days} day${days === 1 ? '' : 's'} ago`; }
  return { when, rel };
}

// Tappable badge; the popover opens above it, or below it with `inline`
// (the small badge in a "Show picks" list).
function adminEditedBadgeHtml(editedAt, inline = false) {
  const { when, rel } = formatAdminEdit(editedAt);
  return `<span class="admin-edit-anchor${inline ? ' pop-below' : ''}">` +
    `<button type="button" class="admin-edited-badge${inline ? ' admin-edited-badge-inline' : ''}" aria-expanded="false">Edited</button>` +
    `<span class="admin-edit-pop" hidden><span class="admin-edit-pop-k">Changed by the commissioner</span>` +
    `<span class="admin-edit-pop-when">${escapeHtml(when)}</span>${rel ? `<span class="admin-edit-pop-rel">${rel}</span>` : ''}</span>` +
    `</span>`;
}

// One document-level handler drives every badge, including ones rendered
// after page load. Only one popover is open at a time; tapping elsewhere or
// pressing Escape closes it.
(function () {
  function closeAll(except) {
    document.querySelectorAll('.admin-edit-anchor .admin-edited-badge[aria-expanded="true"]').forEach((b) => {
      if (b === except) return;
      b.setAttribute('aria-expanded', 'false');
      b.nextElementSibling.hidden = true;
    });
  }
  document.addEventListener('click', (e) => {
    const badge = e.target.closest('.admin-edit-anchor .admin-edited-badge');
    if (!badge) return closeAll();
    // The badge can sit inside other clickable bits of a card.
    e.stopPropagation();
    const pop = badge.nextElementSibling;
    closeAll(badge);
    pop.hidden = !pop.hidden;
    badge.setAttribute('aria-expanded', String(!pop.hidden));
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAll(); });
})();

// The season a league is in right now. NFL/NCAAF seasons straddle the new
// year — a game played in Jan/Feb (playoffs, bowls) still belongs to the
// season that kicked off the previous August, so it keeps the earlier
// calendar year. College basketball runs Nov-Mar and is labeled the same
// way, by the year it tips off, so Jan-Jul belong to the previous year.
function currentSeasonYear(league) {
  const now = new Date();
  const lastMonthOfPrevSeason = league === 'NCAAB' ? 6 : 1;
  return now.getMonth() <= lastMonthOfPrevSeason ? now.getFullYear() - 1 : now.getFullYear();
}

// NCAAB has no ESPN week numbers, so the app numbers its own: Monday-Sunday
// weeks, Week 1 starting on the first Monday of November (opening day).
// Must match services/espn.js. Returns UTC-midnight Dates for that week's
// Monday and Sunday, standing in for (Eastern) calendar dates.
const NCAAB_MAX_WEEK = 22;
function ncaabWeekDays(seasonYear, week) {
  const nov1 = new Date(Date.UTC(seasonYear, 10, 1));
  const firstMonday = 1 + ((8 - nov1.getUTCDay()) % 7);
  const start = new Date(Date.UTC(seasonYear, 10, firstMonday + (week - 1) * 7));
  const end = new Date(start.getTime() + 6 * 86400000);
  return { start, end };
}

// "Nov 16–22" / "Dec 28–Jan 3" for an NCAAB week; '' for other leagues.
function weekDates(league, seasonYear, week) {
  if (league !== 'NCAAB') return '';
  const { start, end } = ncaabWeekDays(seasonYear, week);
  const md = (d, withMonth) => d.toLocaleDateString(undefined, withMonth ? { month: 'short', day: 'numeric', timeZone: 'UTC' } : { day: 'numeric', timeZone: 'UTC' });
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  return `${md(start, true)}–${md(end, !sameMonth)}`;
}

// ESPN's names for football postseason weeks ("Wild Card", "Bowls"), from
// the server's current-week answer (week_names). Keyed `league|year|week`
// -> { name, dates }; dates is set when several weeks share a name (the
// college bowl weeks). A week without one is just "Week N".
const WEEK_NAMES = new Map();
function setWeekNames(years, weekNames) {
  for (const [lg, weeks] of Object.entries(weekNames || {})) {
    for (const [wk, named] of Object.entries(weeks || {})) WEEK_NAMES.set(`${lg}|${years[lg]}|${wk}`, named);
  }
}
const weekNamed = (league, seasonYear, week) => WEEK_NAMES.get(`${league}|${seasonYear}|${week}`) || null;

// "Week 3" or "Wild Card" / "Bowls", without dates. For tight spots.
function weekShort(league, seasonYear, week) {
  const named = weekNamed(league, seasonYear, week);
  return named ? named.name : `Week ${week}`;
}

// "Week 3", plus the dates for NCAAB: "Week 3 (Nov 16–22)", or a
// postseason week's name: "Wild Card", "Bowls (Dec 13–20)". For messages.
function weekText(league, seasonYear, week) {
  const named = weekNamed(league, seasonYear, week);
  if (named) return named.dates ? `${named.name} (${named.dates})` : named.name;
  const dates = weekDates(league, seasonYear, week);
  return dates ? `Week ${week} (${dates})` : `Week ${week}`;
}

// The week-nav label: NCAAB's dates (or a bowl week's) go on a small
// second line.
function weekLabelHtml(league, seasonYear, week) {
  const named = weekNamed(league, seasonYear, week);
  const dates = named ? named.dates : weekDates(league, seasonYear, week);
  return `${named ? named.name : `Week ${week}`}${dates ? `<small>${dates}</small>` : ''}`;
}

// A rough date-only week estimate, used only as a fallback when the server
// can't derive the current week from the actual schedule (e.g. no games
// entered yet). The real default comes from GET /api/games/current-week.
// Admin/users can still navigate to any week manually.
function estimateCurrentWeek(league) {
  const now = new Date();
  if (league === 'NCAAB') {
    const { start } = ncaabWeekDays(currentSeasonYear('NCAAB'), 1);
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const week = Math.floor((today - start.getTime()) / (7 * 86400000)) + 1;
    return Math.max(1, Math.min(NCAAB_MAX_WEEK, week));
  }
  const seasonStart = new Date(currentSeasonYear(), 8, 1); // Sept 1
  if (now < seasonStart) return 1;
  const diffDays = Math.floor((now - seasonStart) / 86400000);
  return Math.max(1, Math.min(18, Math.floor(diffDays / 7) + 1));
}

// League logos, from ESPN's CDN like the team logos. NCAAF and NCAAB share
// the NCAA logo, so each gets a small football or basketball badge.
const LEAGUE_LOGO = {
  NFL: 'https://a.espncdn.com/i/teamlogos/leagues/500/nfl.png',
  NCAA: 'https://a.espncdn.com/i/espn/misc_logos/500/ncaa.png',
  NCAAF: 'https://a.espncdn.com/redesign/assets/img/icons/ESPN-icon-football-college.png',
  NCAAB: 'https://a.espncdn.com/redesign/assets/img/icons/ESPN-icon-basketball.png',
};
function leagueLogoHtml(league, size = 20) {
  const dim = `width:${size}px;height:${size}px`;
  if (league === 'NFL') {
    return `<span class="league-logo" style="${dim}" aria-hidden="true"><img src="${LEAGUE_LOGO.NFL}" alt="" loading="lazy"></span>`;
  }
  if (!LEAGUE_LOGO[league]) return '';
  return `<span class="league-logo ncaa" style="${dim}" aria-hidden="true"><img src="${LEAGUE_LOGO.NCAA}" alt="" loading="lazy">`
    + `<img class="league-logo-sport" src="${LEAGUE_LOGO[league]}" alt="" loading="lazy"></span>`;
}
// Puts the logo in front of the name on every league button under `root`
// (data-league, or data-scope on the leaderboard's tabs).
function addLeagueLogos(root = document, size = 18) {
  root.querySelectorAll('[data-league], [data-scope]').forEach((btn) => {
    const lg = btn.dataset.league || btn.dataset.scope;
    if (btn.querySelector('.league-logo') || !LEAGUE_LOGO[lg] || lg === 'NCAA') return;
    btn.insertAdjacentHTML('afterbegin', leagueLogoHtml(lg, size));
    btn.classList.add('has-logo');
  });
}
