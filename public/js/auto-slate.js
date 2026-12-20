// Admin page, Auto-slate screen (#auto): each league's auto-slate schedule
// and its slate rules, which Quick-slate on the Slate screen uses too (see
// services/autoSlate.js), plus the league's recent auto-slate runs. Loaded
// after admin.html's own script and uses its globals: league, MAX_POINTS,
// escapeHtml, weekText.
const autoSlateUi = (() => {
  const LEAGUES = ['NFL', 'NCAAF', 'NCAAB'];
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const root = () => document.getElementById('autoSlate');

  let data = null; // GET /api/admin/auto-slate: { leagues: { NFL: { config, next } }, runs }
  const saved = {}; // league -> config as saved
  const forms = {}; // league -> config being edited (kept across league switches)
  let conferences = null; // NCAAB conferences, loaded when first needed
  let busy = false;
  let msg = '';

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const dirtyLeagues = () => LEAGUES.filter((lg) => forms[lg] && !same(forms[lg], saved[lg]));
  const fmt = (iso, opts = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) =>
    iso ? new Date(iso).toLocaleString(undefined, opts) : '';
  const dbTime = (s) => (s ? fmt(`${s.replace(' ', 'T')}Z`) : '');
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // ---------- Loading / saving ----------

  async function load() {
    try {
      data = await api.get('/api/admin/auto-slate');
      for (const lg of LEAGUES) {
        const fresh = data.leagues[lg].config;
        // Keep unsaved edits; otherwise follow the saved settings.
        if (!forms[lg] || same(forms[lg], saved[lg])) forms[lg] = clone(fresh);
        saved[lg] = clone(fresh);
      }
    } catch (err) {
      msg = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
    }
    render();
  }

  async function run(fn) {
    if (busy) return;
    busy = true;
    msg = '';
    render();
    try {
      await fn();
    } catch (err) {
      msg = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
    } finally {
      busy = false;
      render();
    }
  }

  function saveSettings() {
    // Team names get checked first; nothing is saved while one is wrong.
    const bad = dirtyLeagues().find((lg) => TEAM_FIELDS.some((f) => teamIssues(lg)[f].length));
    if (bad) {
      msg = `<div class="error-msg">Fix the ${bad} team names under Always include / Never include before saving.</div>`;
      render();
      const target = bad === league ? root().querySelector('.as-text.bad') : root().querySelector('#asMsg');
      if (target) target.scrollIntoView({ block: 'center' });
      return Promise.resolve();
    }
    return run(async () => {
      for (const lg of dirtyLeagues()) {
        const { config, next } = await api.post(`/api/admin/auto-slate/${lg}`, { config: forms[lg] });
        saved[lg] = clone(config);
        forms[lg] = clone(config);
        data.leagues[lg] = { config, next };
      }
      msg = '<div class="ok-msg">Auto-slate settings saved.</div>';
    });
  }

  // ---------- Always / Never include: the team-name check ----------
  // Each league's ESPN teams: undefined = not asked yet, 'loading', null =
  // couldn't load (the server checks again on save), else { known, byName }.
  const teamLists = {};
  async function loadTeams(lg) {
    if (teamLists[lg] !== undefined) return;
    teamLists[lg] = 'loading';
    try {
      const { teams } = await api.get(`/api/admin/teams?league=${lg}`);
      const byName = new Map();
      for (const t of teams) {
        for (const n of [t.name, t.short, t.nickname, t.location]) {
          if (!n) continue;
          const k = n.toUpperCase();
          if (!byName.has(k)) byName.set(k, new Set());
          byName.get(k).add(t.abbr);
        }
      }
      teamLists[lg] = { known: new Set(teams.map((t) => t.abbr.toUpperCase())), byName };
    } catch (err) {
      teamLists[lg] = null;
    }
    if (lg === league) refreshTeamErrors();
  }

  const TEAM_FIELDS = ['include_teams', 'exclude_teams'];
  // What's wrong with a league's two team lists, as { field: [message] }.
  function teamIssues(lg) {
    const c = forms[lg];
    const list = teamLists[lg] && typeof teamLists[lg] === 'object' ? teamLists[lg] : null;
    const out = { include_teams: [], exclude_teams: [] };
    for (const field of TEAM_FIELDS) {
      for (const e of c[field]) {
        if (list && list.known.has(e)) continue;
        const parts = e.split(/\s+/);
        if (parts.length > 1 && (!list || parts.every((x) => list.known.has(x)))) {
          out[field].push(`Put commas between teams: ${parts.join(', ')}`);
        } else if (list) {
          const guess = list.byName.get(e);
          out[field].push(guess
            ? `“${e}” isn’t an abbreviation. Did you mean ${[...guess].join(' or ')}?`
            : `“${e}” isn’t a ${lg} team abbreviation`);
        }
      }
    }
    for (const t of c.exclude_teams) {
      if (c.include_teams.includes(t)) out.exclude_teams.push(`${t} is in Always include too`);
    }
    return out;
  }
  const teamErrHtml = (msgs) => msgs.map((m) => `<div>${escapeHtml(m)}</div>`).join('');

  // Updates the messages under the two boxes in place (a redraw would move
  // the cursor while typing).
  function refreshTeamErrors() {
    const el = root();
    if (!el || !forms[league]) return;
    const issues = teamIssues(league);
    for (const field of TEAM_FIELDS) {
      const box = el.querySelector(`[data-err="${field}"]`);
      const input = el.querySelector(`[data-teams="${field}"]`);
      if (box) box.innerHTML = teamErrHtml(issues[field]);
      if (input) input.classList.toggle('bad', issues[field].length > 0);
    }
  }

  async function loadConferences() {
    if (conferences) return;
    conferences = [];
    try {
      ({ conferences } = await api.get('/api/admin/conferences'));
    } catch (err) {
      conferences = null;
    }
    render();
  }

  // ---------- Small controls ----------

  // A − [n] + stepper (same look as the points steppers). data-path names
  // what it edits.
  const stepper = (path, value, { min = 1, max = MAX_POINTS, label = 'Points', disabled = false } = {}) => `
    <span class="pts-stepper as-stepper" data-min="${min}" data-max="${max}">
      <button type="button" data-step="-1" aria-label="Fewer"${disabled ? ' disabled' : ''}>−</button>
      <input type="number" inputmode="numeric" step="1" min="${min}" max="${max}" value="${value}" data-path="${path}" aria-label="${escapeHtml(label)}"${disabled ? ' disabled' : ''}>
      <button type="button" data-step="1" aria-label="More"${disabled ? ' disabled' : ''}>+</button>
    </span>`;
  const sw = (path, on, label) =>
    `<button type="button" class="switch" role="switch" aria-checked="${!!on}" aria-label="${escapeHtml(label)}" data-toggle="${path}"></button>`;
  const seg = (path, value, options) => `
    <div class="seg full as-seg" role="group">
      ${options.map(([v, text]) => `<button type="button" class="seg-opt" data-seg="${path}" data-val="${v}" aria-pressed="${String(v) === String(value)}">${text}</button>`).join('')}
    </div>`;
  const row = (title, desc, control) => `
    <div class="as-row">
      <div class="as-row-l"><span class="t">${title}</span>${desc ? `<span class="d">${desc}</span>` : ''}</div>
      <div class="as-row-c">${control}</div>
    </div>`;
  const daySelect = (path, day) =>
    `<select data-path="${path}" aria-label="Day">${DAYS.map((d, i) => `<option value="${i}"${i === day ? ' selected' : ''}>${d}</option>`).join('')}</select>`;
  // Every quarter hour, "9:00 AM"; the value is "09:00" (24-hour, Eastern).
  const TIMES = Array.from({ length: 96 }, (_, i) => {
    const h = Math.floor(i / 4);
    const m = (i % 4) * 15;
    return [`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`];
  });
  const timeSelect = (path, time, label) => {
    const opts = TIMES.some(([v]) => v === time) ? TIMES : [[time, time], ...TIMES];
    return `<select data-path="${path}" aria-label="${label}">${opts.map(([v, t]) => `<option value="${v}"${v === time ? ' selected' : ''}>${t}</option>`).join('')}</select>`;
  };

  // ---------- Settings view ----------

  function statusPill(status) {
    const text = { draft: 'Waiting for you', approved: 'Scheduled', posted: 'Posted', discarded: 'Dismissed', skipped: 'Skipped', failed: 'Failed' }[status] || status;
    return `<span class="pill as-${status}">${text}</span>`;
  }

  function runsHtml() {
    const runs = (data.runs || []).filter((r) => r.league === league).slice(0, 6);
    if (!runs.length) return '<div class="as-empty">It hasn’t run yet.</div>';
    return runs.map((r) => {
      const counts = r.counts ? [plural(r.counts.straight, 'game'), plural(r.counts.spread, 'spread'), plural(r.counts.props, 'prop')].join(' · ') : '';
      const when = r.status === 'approved' && r.post_at ? `Posts ${fmt(r.post_at)}`
        : r.status === 'posted' ? `Posted ${dbTime(r.posted_at)}`
        : `Ran ${dbTime(r.created_at)}`;
      const title = r.week ? escapeHtml(weekText(r.league, r.season_year, r.week)) : 'No week';
      return `
        <div class="as-run">
          <div class="as-run-main">
            <div class="as-run-t">${title} ${statusPill(r.status)}</div>
            <div class="as-run-s">${escapeHtml(when)}${counts ? ` · ${counts}` : ''}</div>
            ${r.note && r.status !== 'posted' ? `<div class="as-run-note">${escapeHtml(r.note)}</div>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  function settingsHtml() {
    const c = forms[league];
    const next = data.leagues[league].next;
    const college = league !== 'NFL';
    if (league === 'NCAAB' && !conferences) loadConferences();
    if (teamLists[league] === undefined) loadTeams(league);
    const issues = teamIssues(league);
    const teamsOff = teamLists[league] === null;
    const confHtml = league !== 'NCAAB' ? '' : `
      <div class="as-field">
        <div class="as-label">Conferences <span class="d">${c.conferences.length ? `${c.conferences.length} picked` : 'All of Division I'}</span></div>
        <div class="as-chips">
          ${(conferences || []).map((cf) => `<button type="button" class="as-chip" data-conf="${escapeHtml(cf.id)}" aria-pressed="${c.conferences.includes(String(cf.id))}" title="${escapeHtml(cf.name)}">${escapeHtml(cf.short)}</button>`).join('') || '<span class="d">Loading conferences…</span>'}
        </div>
      </div>`;

    const propsHtml = c.props.map((p, i) => `
      <div class="as-prop">
        <input type="text" class="as-text" maxlength="200" placeholder="Yes/no question" value="${escapeHtml(p.question)}" data-path="props.${i}.question" aria-label="Question">
        <div class="as-prop-foot">${stepper(`props.${i}.points`, p.points)}<button type="button" class="linkish as-danger" data-remove-prop="${i}">Remove</button></div>
      </div>`).join('');

    return `
      <div class="card as-card">
        <div class="as-row as-hero">
          <div class="as-row-l">
            <span class="t">Auto-slate for ${league}</span>
            <span class="d">${saved[league].enabled
              ? `Next run ${escapeHtml(fmt(next.build_at))}, posts ${escapeHtml(fmt(next.post_at))}${saved[league].approval === 'manual' ? ' once you do' : ''}.`
              : 'Off. Sets the slate every week when it’s on.'}</span>
          </div>
          <div class="as-row-c">${sw('enabled', c.enabled, `Auto-slate for ${league}`)}</div>
        </div>
        <div class="as-field">
          ${seg('approval', c.approval, [['auto', 'Post automatically'], ['manual', 'Wait for me']])}
          <div class="as-hint">${c.approval === 'auto'
            ? 'It picks the games at the run time and posts them at the post time, no review.'
            : 'It picks the games at the run time and fills in the Slate screen. Change anything, then Save slate to post it.'}</div>
        </div>
      </div>

      <div class="section-label as-sec">Schedule <span class="as-tz">Eastern time</span></div>
      <div class="card as-card">
        <div class="as-field">
          <div class="as-label">Runs <span class="d">picks the games</span></div>
          <div class="as-when">${daySelect('build.day', c.build.day)}${timeSelect('build.time', c.build.time, 'Run time')}</div>
        </div>
        <div class="as-field">
          <div class="as-label">Posts <span class="d">${c.approval === 'auto' ? 'players see the slate' : 'the soonest it can go up'}</span></div>
          <div class="as-when">${daySelect('post.day', c.post.day)}${timeSelect('post.time', c.post.time, 'Post time')}</div>
        </div>
        ${row('Notify me', 'A push to admins when it runs', sw('notify_admins', c.notify_admins, 'Notify admins'))}
      </div>

      <div class="as-rules-head">
        <div class="section-label as-sec">Slate rules</div>
        <div class="as-hint">Quick-slate on the Slate screen uses these too.</div>
      </div>
      <div class="section-label as-sec">Games</div>
      <div class="card as-card">
        ${row('Straight-up picks', 'How many games', stepper('games', c.games, { min: 0, max: 60, label: 'Games' }))}
        ${row('Close games', `Of those, how many have a spread of ${c.close_spread} or less`, stepper('close_games', c.close_games, { min: 0, max: 60, label: 'Close games' }))}
        ${row('“Close” means', 'Spread of this many points or less', `<input type="number" class="as-num" min="0.5" max="30" step="0.5" value="${c.close_spread}" data-path="close_spread" aria-label="Close game spread">`)}
        ${college ? `
          <div class="as-field">
            <div class="as-label">Matchups</div>
            ${seg('ranked', c.ranked, [['any', 'Any game'], ['one', 'A ranked team'], ['both', 'Both ranked']])}
          </div>
          ${row('Ranked first', 'Fill spots with ranked matchups before closer games', sw('prefer_ranked', c.prefer_ranked, 'Ranked first'))}` : ''}
        ${confHtml}
        <div class="as-field">
          <div class="as-label">Always include</div>
          <div class="as-team-hint">When these teams play, their game is picked first, even if it isn’t a close game${league === 'NCAAB' ? ', ranked, or in your conferences' : college ? ' or ranked' : ''}. It counts toward your number of games. Use ESPN team abbreviations, separated by commas.</div>
          <input type="text" class="as-text${issues.include_teams.length ? ' bad' : ''}" placeholder="${league === 'NFL' ? 'KC, DAL' : 'UGA, TA&amp;M'}" value="${escapeHtml(c.include_teams.join(', '))}" data-teams="include_teams" autocapitalize="characters" autocomplete="off" spellcheck="false">
          <div class="as-team-err" data-err="include_teams">${teamErrHtml(issues.include_teams)}</div>
        </div>
        <div class="as-field">
          <div class="as-label">Never include</div>
          <div class="as-team-hint">These teams’ games are never picked. Abbreviations separated by commas.</div>
          <input type="text" class="as-text${issues.exclude_teams.length ? ' bad' : ''}" placeholder="${league === 'NFL' ? 'NYJ, CAR' : 'ALA, MICH'}" value="${escapeHtml(c.exclude_teams.join(', '))}" data-teams="exclude_teams" autocapitalize="characters" autocomplete="off" spellcheck="false">
          <div class="as-team-err" data-err="exclude_teams">${teamErrHtml(issues.exclude_teams)}</div>
        </div>
        ${teamsOff ? '<div class="as-hint">Couldn’t load the team list to check the names right now. They’re checked again when you save.</div>' : ''}
      </div>

      <div class="section-label as-sec">Spread picks</div>
      <div class="card as-card">
        ${row('Spread picks', 'How many', stepper('spreads', c.spreads, { min: 0, max: 30, label: 'Spread picks' }))}
        <div class="as-field">
          <div class="as-label">On which games</div>
          ${seg('spread_games', c.spread_games, [['slate', 'Slate games'], ['other', 'Other games'], ['any', 'Any game']])}
          <div class="as-hint">${{ slate: 'A spread pick on a game that’s also a straight pick.', other: 'Games that aren’t straight picks, so the week has more games in it.', any: 'Whichever games fit best.' }[c.spread_games]}</div>
        </div>
        <div class="as-field">
          <div class="as-label">Which spreads</div>
          ${seg('spread_pick', c.spread_pick, [['biggest', 'Biggest'], ['closest', 'Closest']])}
          <div class="as-hint">${c.spread_pick === 'biggest' ? 'Lopsided games, where picking the winner is too easy.' : 'The tightest lines.'}</div>
        </div>
        <div class="as-field">
          <div class="as-label">Whole-number lines <span class="d">spread picks need a half point so they can’t push</span></div>
          <select data-path="whole_lines" aria-label="Whole-number lines">
            <option value="up"${c.whole_lines === 'up' ? ' selected' : ''}>Favorite gives a half more (−3 → −3.5)</option>
            <option value="down"${c.whole_lines === 'down' ? ' selected' : ''}>Favorite gives a half less (−3 → −2.5)</option>
            <option value="skip"${c.whole_lines === 'skip' ? ' selected' : ''}>Skip that game</option>
          </select>
        </div>
      </div>

      <div class="section-label as-sec">Points</div>
      <div class="card as-card">
        ${row('Game', 'Any straight pick', stepper('points.game', c.points.game))}
        ${row('Close game', 'A game gets the highest value that fits', stepper('points.close', c.points.close))}
        ${college ? row('Ranked matchup', 'Both teams ranked', stepper('points.ranked', c.points.ranked)) : ''}
        ${row('Spread pick', '', stepper('points.spread', c.points.spread))}
      </div>

      <div class="section-label as-sec">Props <span class="as-tz">added every week, lock at the first kickoff</span></div>
      <div class="as-props">${propsHtml || '<div class="as-empty">No weekly props.</div>'}</div>
      ${c.props.length < 10 ? '<button type="button" class="btn secondary tiny" data-act="add-prop">+ Add a weekly prop</button>' : ''}

      <div class="section-label as-sec">Recent runs</div>
      <div class="as-runs">${runsHtml()}</div>
      <div style="height:90px"></div>`;
  }

  // ---------- Rendering + events ----------

  function render() {
    const el = root();
    if (!el) return;
    updateSaveBar();
    if (!data) {
      el.innerHTML = `${msg}<div class="as-empty">Loading…</div>`;
      return;
    }
    const keep = document.activeElement && el.contains(document.activeElement) ? document.activeElement.dataset.path || document.activeElement.dataset.teams : null;
    el.innerHTML = `<div id="asMsg">${msg}</div>${settingsHtml()}`;
    if (keep) {
      const again = el.querySelector(`[data-path="${keep}"], [data-teams="${keep}"]`);
      if (again) again.focus();
    }
    if (toRules) {
      toRules = false;
      const head = el.querySelector('.as-rules-head');
      if (head) head.scrollIntoView({ block: 'start' });
    }
  }
  // Set by the Slate page's "Edit rules" link: the next render scrolls to
  // the Slate rules instead of staying at the top.
  let toRules = false;

  function updateSaveBar() {
    const bar = document.getElementById('autoSaveBar');
    if (!bar) return;
    const d = dirtyLeagues();
    bar.style.display = d.length && adminView === 'auto' ? 'flex' : 'none';
    document.getElementById('autoSaveText').textContent = `${d.join(', ')} auto-slate`;
    document.getElementById('autoSaveBtn').disabled = busy;
    updateBarSpace();
  }

  // Reads/writes "a.b.0.c" in an object.
  function setPath(obj, path, value) {
    const keys = path.split('.');
    let o = obj;
    for (const k of keys.slice(0, -1)) o = o[k];
    o[keys[keys.length - 1]] = value;
  }
  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
  }

  // A field changed: settle its value into the league's form and redraw
  // (counts, hints and dependent fields change).
  function fieldChanged(input) {
    const path = input.dataset.path;
    let v = input.value;
    if (input.type === 'number' || (input.tagName === 'SELECT' && /\.day$/.test(path))) {
      v = Number(v);
      const wrap = input.closest('.as-stepper');
      if (wrap) {
        const min = Number(wrap.dataset.min);
        const max = Number(wrap.dataset.max);
        if (!Number.isInteger(v) || v < min || v > max) {
          input.value = getPath(forms[league], path);
          msg = `<div class="error-msg">That must be a whole number from ${min} to ${max}.</div>`;
          render();
          return;
        }
      }
    }
    setPath(forms[league], path, v);
    render();
  }

  function onClick(e) {
    const t = e.target.closest('button');
    if (!t || !root().contains(t)) return;
    const c = forms[league];
    if (t.dataset.step) {
      const wrap = t.closest('.as-stepper');
      const input = wrap.querySelector('input');
      if (input.disabled) return;
      input.value = Math.max(Number(wrap.dataset.min), Math.min(Number(wrap.dataset.max), (Number(input.value) || 0) + Number(t.dataset.step)));
      fieldChanged(input);
    } else if (t.dataset.toggle) {
      setPath(c, t.dataset.toggle, !getPath(c, t.dataset.toggle));
      render();
    } else if (t.dataset.seg) {
      setPath(c, t.dataset.seg, t.dataset.val);
      render();
    } else if (t.dataset.conf) {
      const id = String(t.dataset.conf);
      const i = c.conferences.indexOf(id);
      if (i >= 0) c.conferences.splice(i, 1); else c.conferences.push(id);
      render();
    } else if (t.dataset.removeProp) {
      c.props.splice(Number(t.dataset.removeProp), 1);
      render();
    } else if (t.dataset.act === 'add-prop') {
      c.props.push({ question: '', points: c.points.game });
      render();
      root().querySelector(`[data-path="props.${c.props.length - 1}.question"]`)?.focus();
    }
  }

  // Text is kept as typed, without a redraw (which would lose the cursor).
  function onInput(e) {
    const el = e.target;
    if (!root().contains(el)) return;
    if (el.dataset.teams) {
      // Commas separate teams; a space inside an entry gets flagged instead.
      forms[league][el.dataset.teams] = el.value.split(',').map((x) => x.trim().replace(/\s+/g, ' ').toUpperCase()).filter(Boolean);
      updateSaveBar();
      refreshTeamErrors();
    } else if (el.dataset.path && el.type === 'text') {
      setPath(forms[league], el.dataset.path, el.value);
      updateSaveBar();
    }
  }

  function onChange(e) {
    const el = e.target;
    if (!root().contains(el) || !el.dataset.path || el.type === 'text') return;
    fieldChanged(el);
  }

  document.addEventListener('click', (e) => { if (root() && root().contains(e.target)) onClick(e); });
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  document.getElementById('autoSaveBtn').addEventListener('click', saveSettings);
  document.getElementById('autoDiscardBtn').addEventListener('click', () => {
    if (confirm('Throw away your unsaved Auto-slate settings?')) discard();
  });

  // Back to the saved settings, every league.
  function discard() {
    for (const lg of LEAGUES) if (saved[lg]) forms[lg] = clone(saved[lg]);
    msg = '';
    render();
  }
  window.addEventListener('beforeunload', (e) => {
    if (dirtyLeagues().length) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  return {
    // Called when the screen opens and when the league changes.
    show() {
      if (!data) load(); else render();
    },
    dirty: () => dirtyLeagues().length > 0,
    jumpToRules() { toRules = true; },
    discard,
    updateSaveBar,
  };
})();
