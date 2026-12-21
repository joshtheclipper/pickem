// Admin page, Weekly report screens: #reports lists every report, and
// #reports/<id> is the editor. Each section of a report is a card the
// commissioner can rewrite, move, hide or delete; the auto sections
// (standings, island picks, highlights) fill themselves in from the data
// (services/reports.js). Beside the editor (or under the Preview switch on
// a phone) the report is drawn exactly as players will see it, with
// js/report-view.js. Changes save themselves as you go.
// Loaded after admin.html's own script and uses its globals: api,
// escapeHtml, avatarHtml, updateBarSpace, ReportView.
const reportsUi = (() => {
  const root = () => document.getElementById('reportsAdmin');
  const bar = () => document.getElementById('reportBar');

  const SVG = (d, w = 2.2) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    text: SVG('<path d="M5 6h14M5 11h14M5 16h9"/>'),
    standings: SVG('<path d="M4 20V13h5v7M9 20V8h6v12M15 20v-9h5v9M3 20h18"/>'),
    islands: SVG('<path d="M3 20h18M12 20v-7M12 13c-3-4-7-3-8-1M12 13c3-4 7-3 8-1M12 13c0-4-2-6-5-7M12 13c0-4 2-6 5-7"/>'),
    highlights: SVG('<path d="M12 3l2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.5 6.7 19.4l1.2-6L3.4 9.3l6-.7z"/>'),
    props_up: SVG('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'),
    image: SVG('<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>'),
    up: SVG('<path d="M12 19V5M6 11l6-6 6 6"/>', 2.4),
    down: SVG('<path d="M12 5v14M6 13l6 6 6-6"/>', 2.4),
    eye: SVG('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    eyeOff: SVG('<path d="M3 3l18 18M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
    trash: SVG('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
    refresh: SVG('<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>', 2.4),
    plus: SVG('<path d="M12 5v14M5 12h14"/>', 2.6),
    chev: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  };
  const TYPES = {
    text: { name: 'Text', desc: 'Banter, news, what’s coming up' },
    standings: { name: 'Standings', desc: 'With places moved since the last report' },
    islands: { name: 'Island picks 🏝️', desc: 'Picks where a player stood alone' },
    highlights: { name: 'Around the league', desc: 'Top scorer, movers, streaks' },
    props_up: { name: 'Prop pickers', desc: 'Whose turn it is to send a prop' },
    image: { name: 'Photo / GIF', desc: 'A meme or a screenshot' },
  };
  const AUTO = ['standings', 'islands', 'highlights'];
  const HL_KIND = { top_scorer: 'Top scorer', climber: 'Climber', faller: 'Faller', hot: 'Hot streak', cold: 'Cold streak', last: 'Last place' };
  const SCOPES = [['overall', 'Overall'], ['NFL', 'NFL'], ['NCAAF', 'NCAAF'], ['NCAAB', 'NCAAB']];
  const STATUS = { draft: 'Draft', scheduled: 'Scheduled', published: 'Live' };

  let list = null; // GET /api/reports/admin/all
  let report = null; // the report being edited; the browser's copy is the one that counts while typing
  let mode = 'edit'; // phone: 'edit' | 'preview'
  let msg = ''; // a line above the editor: an error, or "Published"
  let busy = false; // a publish / refresh / upload is under way
  let scheduling = false; // the Schedule card is open

  // Autosave: 800 ms after the last change. `saving` is the request in
  // flight; `dirty` means there are changes it doesn't carry.
  let saveTimer = null;
  let saving = null;
  let dirty = false;
  let saveError = '';

  const newId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const dbDate = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`) : null);
  const fmt = (d, opts = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) => (d ? d.toLocaleString(undefined, opts) : '');
  const blockById = (id) => report.blocks.find((b) => b.id === id);
  const pending = () => dirty || !!saving || !!saveTimer;

  // ---------- The list ----------

  async function showList() {
    report = null;
    scheduling = false;
    msg = '';
    renderBar();
    if (!list) root().innerHTML = '<div class="empty">Loading…</div>';
    else renderList();
    try {
      list = (await api.get('/api/reports/admin/all')).reports;
    } catch (err) {
      root().innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
      return;
    }
    if (!report) renderList();
  }

  function renderList() {
    const item = (r) => {
      let sub;
      if (r.status === 'published') sub = `Posted ${fmt(dbDate(r.published_at), { weekday: 'short', month: 'short', day: 'numeric' })}${r.reactions ? ` · ${r.reactions} reaction${r.reactions === 1 ? '' : 's'}` : ''}`;
      else if (r.status === 'scheduled') sub = `Publishes ${fmt(new Date(r.publish_at))}`;
      else sub = `Edited ${fmt(dbDate(r.updated_at))}`;
      return `
        <a class="as-run rpe-run" href="#reports/${r.id}">
          <span class="as-run-main">
            <span class="as-run-t">${escapeHtml(r.title)}<span class="pill rpe-pill s-${r.status}">${STATUS[r.status]}</span></span>
            <span class="as-run-s">${r.subtitle ? `${escapeHtml(r.subtitle)} · ` : ''}${sub}</span>
            ${r.excerpt ? `<span class="rpe-run-x">${escapeHtml(r.excerpt)}</span>` : ''}
          </span>
          <span class="as-chev">${ICON.chev}</span>
        </a>`;
    };
    const open = list.filter((r) => r.status !== 'published');
    const done = list.filter((r) => r.status === 'published');
    root().innerHTML = `
      ${msg}
      <div class="rpe-new-card">
        <div class="rpe-new-main">
          <div class="rpe-new-t">Write this week’s report</div>
          <div class="rpe-new-d">Standings, island picks and highlights fill themselves in. You add the trash talk.</div>
        </div>
        <button type="button" class="btn" data-act="new">${ICON.plus} New report</button>
      </div>
      ${open.length ? `<div class="section-label as-sec">In progress</div><div class="as-runs">${open.map(item).join('')}</div>` : ''}
      ${done.length ? `<div class="section-label as-sec">Posted</div><div class="as-runs">${done.map(item).join('')}</div>` : ''}
      ${!list.length ? '<div class="as-empty" style="margin-top:14px">No reports yet.</div>' : ''}`;
  }

  async function createReport(btn) {
    btn.disabled = true;
    try {
      const { report: r } = await api.post('/api/reports/admin');
      list = null;
      location.hash = `reports/${r.id}`;
    } catch (err) {
      btn.disabled = false;
      msg = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
      renderList();
    }
  }

  // ---------- The editor ----------

  async function showEditor(id) {
    msg = '';
    scheduling = false;
    mode = 'edit';
    root().innerHTML = '<div class="empty">Loading…</div>';
    renderBar();
    try {
      // A report that isn't live yet gets its numbers brought up to date
      // on opening; a live one keeps what players are already looking at.
      let { report: r } = await api.get(`/api/reports/admin/${id}`);
      if (r.status !== 'published') ({ report: r } = await api.post(`/api/reports/admin/${id}/refresh`));
      report = r;
    } catch (err) {
      root().innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div><a class="linkish" href="#reports">Back to reports</a>`;
      return;
    }
    render();
  }

  function render() {
    if (!report) return;
    const r = report;
    const periods = r.periods || [];
    const canMove = r.status !== 'published' && periods.length > 1;
    root().innerHTML = `
      <div class="rpe">
        ${msg}
        <div class="seg full rpe-mode" role="group" aria-label="Edit or preview">
          <button type="button" class="seg-opt" data-act="mode" data-mode="edit" aria-pressed="${mode === 'edit'}">Edit</button>
          <button type="button" class="seg-opt" data-act="mode" data-mode="preview" aria-pressed="${mode === 'preview'}">Preview</button>
        </div>
        <div class="rpe-grid mode-${mode}">
          <div class="rpe-edit">
            ${scheduling ? scheduleCard() : ''}
            <div class="card rpe-cover">
              <div class="rpe-cover-top">
                <span class="pill rpe-pill s-${r.status}">${STATUS[r.status]}</span>
                <span class="rpe-save" id="rpeSave"></span>
              </div>
              <label class="rpe-field"><span class="rpe-label">Title</span>
                <input class="rpe-input rpe-title-in" data-f="title" maxlength="80" value="${escapeHtml(r.title)}" placeholder="Weekly Report"></label>
              <label class="rpe-field"><span class="rpe-label">Subtitle</span>
                <input class="rpe-input" data-f="subtitle" maxlength="120" value="${escapeHtml(r.subtitle)}" placeholder="Week 16 · Dec 15–21"></label>
              ${canMove ? `
                <label class="rpe-field"><span class="rpe-label">Covers <span class="rpe-hint-inline">island picks and highlights come from this week</span></span>
                  <select class="rpe-input" data-act="period">${periods.map((p) => `<option value="${p.week}"${p.week === r.period_week ? ' selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}</select></label>` : ''}
            </div>
            ${r.blocks.map((b, i) => blockCard(b, i)).join('')}
            <div class="rpe-add">
              <div class="section-label">Add a section</div>
              <div class="rpe-add-grid">
                ${Object.entries(TYPES).map(([type, t]) => `
                  <button type="button" class="rpe-add-btn" data-act="add" data-type="${type}">
                    <span class="rpe-b-ic">${ICON[type]}</span><span><span class="rpe-add-t">${t.name}</span><span class="rpe-add-d">${t.desc}</span></span>
                  </button>`).join('')}
              </div>
            </div>
            <button type="button" class="linkish as-danger rpe-delete" data-act="delete">Delete this report</button>
          </div>
          <div class="rpe-preview">
            <div class="rpe-preview-label">What players see</div>
            <div class="rpe-phone" id="rpePreview">${ReportView.html(r, { me: null, interactive: false })}</div>
          </div>
        </div>
      </div>`;
    root().querySelectorAll('textarea').forEach(autosize);
    renderSaveState();
    renderBar();
  }

  function blockCard(b, i) {
    const t = TYPES[b.type];
    const last = report.blocks.length - 1;
    return `
      <div class="card rpe-block${b.hidden ? ' is-hidden' : ''}" data-b="${b.id}">
        <div class="rpe-b-head">
          <span class="rpe-b-ic">${ICON[b.type]}</span>
          <span class="rpe-b-name">${t.name}${b.hidden ? ' <span class="pill">Hidden</span>' : ''}</span>
          <span class="rpe-b-acts">
            <button type="button" class="rpe-ic-btn" data-act="up" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>${ICON.up}</button>
            <button type="button" class="rpe-ic-btn" data-act="down" aria-label="Move down" ${i === last ? 'disabled' : ''}>${ICON.down}</button>
            <button type="button" class="rpe-ic-btn" data-act="hide" aria-label="${b.hidden ? 'Show' : 'Hide'} this section" aria-pressed="${b.hidden}">${b.hidden ? ICON.eyeOff : ICON.eye}</button>
            <button type="button" class="rpe-ic-btn danger" data-act="remove" aria-label="Delete this section">${ICON.trash}</button>
          </span>
        </div>
        <div class="rpe-b-body">${BODY[b.type](b)}</div>
      </div>`;
  }

  const refreshBtn = '<button type="button" class="btn secondary tiny rpe-refresh" data-act="refresh">' + ICON.refresh + ' Refresh</button>';
  const autoNote = (extra = '') => `<div class="rpe-hint">${extra}Numbers update when you open this report or tap Refresh${report.status === 'scheduled' ? ', and again when it goes out' : ''}.</div>`;

  const BODY = {
    text: (b) => `
      <input class="rpe-input rpe-heading" data-f="heading" maxlength="120" value="${escapeHtml(b.data.heading)}" placeholder="Heading (optional)">
      <textarea class="rpe-input rpe-textarea" data-f="body" rows="3" placeholder="Say something… Cowboys stink, IU got robbed 🍿">${escapeHtml(b.data.body)}</textarea>
      <div class="rpe-hint">**bold** · *italic* · leave a blank line for a new paragraph</div>`,

    standings: (b) => {
      const rows = b.data.rows;
      const top = (rows || []).slice(0, 3).map((r) => `<span class="rpe-mini">${r.rank}. ${escapeHtml(r.username)} <b>${r.points}</b></span>`).join('');
      return `
        <div class="seg full rpe-scope" role="group" aria-label="Which standings">
          ${SCOPES.map(([v, label]) => `<button type="button" class="seg-opt" data-act="scope" data-scope="${v}" aria-pressed="${b.data.scope === v}">${label}</button>`).join('')}
        </div>
        <div class="rpe-auto-row">
          <div class="rpe-minis">${rows ? (top || '<span class="rpe-hint">No players yet.</span>') : '<span class="rpe-hint">Loading…</span>'}</div>
          ${refreshBtn}
        </div>
        ${autoNote('▲▼ show places moved since the last report. ')}`;
    },

    islands: (b) => {
      const items = b.data.items || [];
      const rows = items
        .map((it) => {
          const p = person(it.user_id);
          const mark = it.result === 'won' ? '✅' : it.result === 'lost' ? '❌' : '⏳';
          return `
            <div class="rpe-item${it.include === false ? ' off' : ''}">
              <input type="checkbox" class="rpe-check" data-item="${escapeHtml(it.key)}" data-f="include" ${it.include !== false ? 'checked' : ''} aria-label="Include ${escapeHtml(p.username)}’s pick">
              <span class="rpe-item-who">${avatarHtml(p, 22)}<span>${escapeHtml(p.username)}</span></span>
              <input class="rpe-input rpe-item-in" data-item="${escapeHtml(it.key)}" data-f="label" maxlength="200" value="${escapeHtml(it.label)}">
              <span class="rpe-item-mark" title="${it.result || 'not decided yet'}">${mark}</span>
            </div>`;
        })
        .join('');
      return `
        ${items.length ? `<div class="rpe-items">${rows}</div>` : '<div class="rpe-empty">No island picks this week. A pick counts when its player was the only one on that side, with 3 or more players picking.</div>'}
        <div class="rpe-auto-row"><span class="rpe-hint">Untick any you’d rather leave out. Labels can be rewritten.</span>${refreshBtn}</div>`;
    },

    highlights: (b) => {
      const items = b.data.items || [];
      const rows = items
        .map((it) => `
          <div class="rpe-item rpe-hl${it.include === false ? ' off' : ''}">
            <input type="checkbox" class="rpe-check" data-item="${escapeHtml(it.key)}" data-f="include" ${it.include !== false ? 'checked' : ''} aria-label="Include this line">
            <span class="rpe-hl-main">
              <span class="rpe-hl-kind k-${it.kind}">${HL_KIND[it.kind] || ''}</span>
              <textarea class="rpe-input rpe-item-in rpe-item-ta" data-item="${escapeHtml(it.key)}" data-f="text" maxlength="200" rows="1">${escapeHtml(it.text)}</textarea>
            </span>
          </div>`)
        .join('');
      return `
        ${items.length ? `<div class="rpe-items">${rows}</div>` : '<div class="rpe-empty">Nothing to call out yet. Highlights come from the week’s graded picks.</div>'}
        <div class="rpe-auto-row"><span class="rpe-hint">Untick or rewrite any line.</span>${refreshBtn}</div>`;
    },

    props_up: (b) => {
      const players = Object.values(report.people || {}).sort((a, c) => a.username.localeCompare(c.username));
      return `
        <div class="rpe-label">Who’s up</div>
        <div class="as-chips rpe-people">
          ${players.map((p) => `<button type="button" class="as-chip rpe-person" data-act="person" data-user="${p.user_id}" aria-pressed="${b.data.user_ids.includes(p.user_id)}">${avatarHtml(p, 20)}${escapeHtml(p.username)}</button>`).join('')}
        </div>
        <label class="rpe-field"><span class="rpe-label">Message</span>
          <input class="rpe-input" data-f="message" maxlength="200" value="${escapeHtml(b.data.message)}" placeholder="you’re up for a prop pick! 🔥"></label>
        ${b.data.user_ids.length ? '' : '<div class="rpe-hint">Pick at least one player, or players won’t see this section.</div>'}`;
    },

    image: (b) => {
      if (!b.data.image_id) {
        return `
          <label class="rpe-drop">
            <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-act="upload" hidden>
            <span class="rpe-b-ic">${ICON.image}</span>
            <span><span class="rpe-add-t">Choose a photo or GIF</span><span class="rpe-add-d">JPEG, PNG, WebP or GIF · GIFs up to 6 MB</span></span>
          </label>`;
      }
      return `
        <div class="rpe-img"><img src="/api/reports/images/${b.data.image_id}" alt=""></div>
        <div class="rpe-img-acts">
          <label class="btn secondary tiny"><input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-act="upload" hidden>Replace</label>
          <button type="button" class="btn secondary tiny" data-act="img-remove">Remove</button>
        </div>
        <input class="rpe-input" data-f="caption" maxlength="200" value="${escapeHtml(b.data.caption)}" placeholder="Caption (optional)">`;
    },
  };

  function person(id) {
    return (report.people && report.people[id]) || { user_id: id, username: 'Someone', avatar_v: null };
  }

  function scheduleCard() {
    // Default: tomorrow at 9 AM, or whatever's already set.
    const d = report.publish_at ? new Date(report.publish_at) : (() => {
      const t = new Date();
      t.setDate(t.getDate() + 1);
      t.setHours(9, 0, 0, 0);
      return t;
    })();
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    return `
      <div class="card rpe-schedule" id="rpeSchedule">
        <div class="rpe-b-name">Schedule this report</div>
        <div class="rpe-hint">It publishes itself then, and the numbers update first. Until then players can’t see it.</div>
        <input type="datetime-local" class="rpe-input" id="rpeWhen" value="${local}">
        <div class="rpe-sched-acts">
          <button type="button" class="btn secondary" data-act="sched-cancel">Cancel</button>
          <button type="button" class="btn" data-act="sched-set">Schedule</button>
        </div>
      </div>`;
  }

  // ---------- Bottom bar ----------

  function renderBar() {
    const el = bar();
    if (!el) return;
    if (!report) {
      el.style.display = 'none';
      updateBarSpace();
      return;
    }
    let title;
    let sub;
    let acts;
    if (report.status === 'published') {
      title = 'Live';
      sub = 'Edits show to players right away';
      acts = '<button type="button" class="btn edge-bar-secondary" data-act="unpublish">Unpublish</button><button type="button" class="btn" data-act="view">View</button>';
    } else if (report.status === 'scheduled') {
      title = 'Scheduled';
      sub = `Publishes ${fmt(new Date(report.publish_at))}`;
      acts = '<button type="button" class="btn edge-bar-secondary" data-act="unschedule">Unschedule</button><button type="button" class="btn" data-act="publish">Publish now</button>';
    } else {
      title = 'Draft';
      sub = 'Only you can see it';
      acts = '<button type="button" class="btn edge-bar-secondary" data-act="schedule">Schedule</button><button type="button" class="btn" data-act="publish">Publish</button>';
    }
    el.innerHTML = `
      <div class="lock-copy"><div class="lock-title">${title}</div><div class="lock-sub">${escapeHtml(sub)}</div></div>
      <div class="edge-bar-actions">${acts}</div>`;
    el.querySelectorAll('button').forEach((b) => (b.disabled = busy));
    el.style.display = 'flex';
    updateBarSpace();
  }

  // ---------- Saving ----------

  function renderSaveState() {
    const el = document.getElementById('rpeSave');
    if (!el) return;
    if (saveError) el.innerHTML = `<span class="rpe-save-err">Not saved: ${escapeHtml(saveError)}</span>`;
    else if (pending()) el.textContent = 'Saving…';
    else el.innerHTML = '<span class="rpe-save-ok">✓ Saved</span>';
  }

  let previewTimer = null;
  function renderPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      const el = document.getElementById('rpePreview');
      if (el && report) el.innerHTML = ReportView.html(report, { me: null, interactive: false });
    }, 120);
  }

  // Something was typed or ticked: redraw the preview, save in a moment.
  function changed() {
    dirty = true;
    renderSaveState();
    renderPreview();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save(), 800);
  }

  // Sends the report. adopt: take the server's copy afterwards and redraw
  // (after adding an auto section or switching the standings, whose
  // numbers come from the server). Otherwise the browser's copy stays, so
  // nothing jumps under the commissioner's fingers mid-sentence.
  async function save({ adopt = false } = {}) {
    clearTimeout(saveTimer);
    saveTimer = null;
    const sent = report; // taken now: leaving the editor clears `report`
    while (saving) await saving.catch(() => {});
    if (!sent || (!dirty && !adopt)) {
      renderSaveState();
      return;
    }
    dirty = false;
    saveError = '';
    renderSaveState();
    saving = api.put(`/api/reports/admin/${sent.id}`, { title: sent.title, subtitle: sent.subtitle, blocks: sent.blocks });
    try {
      const { report: fresh } = await saving;
      if (report !== sent) return; // moved on to another report
      if (adopt) {
        report = fresh;
        render();
      } else {
        report.updated_at = fresh.updated_at;
        report.edited_at = fresh.edited_at;
      }
    } catch (err) {
      dirty = true;
      saveError = err.message;
    } finally {
      saving = null;
      renderSaveState();
    }
  }

  // Runs a server action on the report (publish, refresh, ...) once any
  // edits are saved, then shows the answer.
  async function act(fn, okMsg = '') {
    if (busy) return;
    busy = true;
    msg = '';
    renderBar();
    try {
      await save();
      if (saveError) throw new Error(saveError);
      const { report: fresh } = await fn();
      report = fresh;
      msg = okMsg ? `<div class="ok-msg">${okMsg}</div>` : '';
      list = null;
    } catch (err) {
      msg = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
    } finally {
      busy = false;
      render();
    }
  }

  // ---------- Images ----------

  const loadImage = (file) =>
    new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve({ img, url });
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('That file isn’t an image this browser can read'));
      };
      img.src = url;
    });

  // Photos are shrunk to 1400px on the long side as a JPEG; GIFs go up as
  // they are, so they keep moving.
  async function prepare(file) {
    const { img, url } = await loadImage(file);
    try {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (file.type === 'image/gif') return { blob: file, type: 'image/gif', w, h };
      const scale = Math.min(1, 1400 / Math.max(w, h));
      const cw = Math.round(w * scale);
      const ch = Math.round(h * scale);
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // transparent PNGs get a white background, not black
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(img, 0, 0, cw, ch);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.86));
      if (!blob) throw new Error('Couldn’t read that photo');
      return { blob, type: 'image/jpeg', w: cw, h: ch };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function upload(block, file) {
    if (busy) return;
    busy = true;
    msg = '<div class="ok-msg">Uploading…</div>';
    render();
    try {
      if (file.type === 'image/gif' && file.size > 6 * 1024 * 1024) throw new Error('That GIF is over 6 MB. Try a smaller one.');
      const { blob, type, w, h } = await prepare(file);
      const res = await fetch(`/api/reports/admin/images?w=${w}&h=${h}`, { method: 'PUT', headers: { 'Content-Type': type }, body: blob, credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
      block.data.image_id = data.image_id;
      report.images = { ...(report.images || {}), [data.image_id]: { width: w, height: h } };
      msg = '';
      dirty = true;
    } catch (err) {
      msg = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
    } finally {
      busy = false;
      render();
      if (dirty) save();
    }
  }

  // ---------- Events ----------

  function autosize(t) {
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + 2}px`;
  }

  function newBlock(type) {
    const data = {
      text: { heading: '', body: '' },
      standings: { scope: 'overall', rows: null },
      islands: { items: [] },
      highlights: { items: [] },
      props_up: { user_ids: [], message: 'you’re up for a prop pick! 🔥' },
      image: { image_id: null, caption: '' },
    }[type];
    return { id: newId(), type, hidden: false, data };
  }

  function onInput(e) {
    const t = e.target;
    if (!report || !t.dataset.f || t.type === 'checkbox') return;
    if (t.tagName === 'TEXTAREA') autosize(t);
    const f = t.dataset.f;
    if (f === 'title' || f === 'subtitle') {
      report[f] = t.value;
      return changed();
    }
    const wrap = t.closest('[data-b]');
    const b = wrap && blockById(wrap.dataset.b);
    if (!b) return;
    if (t.dataset.item) {
      const it = b.data.items.find((x) => x.key === t.dataset.item);
      if (!it) return;
      it[f] = t.value;
      it.edited = true;
    } else {
      b.data[f] = t.value;
    }
    changed();
  }

  function onChange(e) {
    const t = e.target;
    if (!report) return;
    if (t.dataset.act === 'period') {
      const week = Number(t.value);
      act(() => api.post(`/api/reports/admin/${report.id}/period`, { week }));
      return;
    }
    if (t.dataset.act === 'upload') {
      const b = blockById(t.closest('[data-b]').dataset.b);
      if (t.files && t.files[0]) upload(b, t.files[0]);
      return;
    }
    if (t.type === 'checkbox' && t.dataset.item) {
      const b = blockById(t.closest('[data-b]').dataset.b);
      const it = b && b.data.items.find((x) => x.key === t.dataset.item);
      if (!it) return;
      it.include = t.checked;
      t.closest('.rpe-item').classList.toggle('off', !t.checked);
      changed();
    }
  }

  async function onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.tagName === 'SELECT' || btn.tagName === 'INPUT') return;
    const a = btn.dataset.act;
    if (a === 'new') return createReport(btn);
    if (!report) return;
    const wrap = btn.closest('[data-b]');
    const b = wrap && blockById(wrap.dataset.b);
    const i = b ? report.blocks.indexOf(b) : -1;

    switch (a) {
      case 'mode':
        mode = btn.dataset.mode;
        render();
        window.scrollTo(0, 0);
        return;
      case 'up':
      case 'down': {
        const j = a === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= report.blocks.length) return;
        [report.blocks[i], report.blocks[j]] = [report.blocks[j], report.blocks[i]];
        render();
        const moved = root().querySelector(`[data-b="${b.id}"]`);
        if (moved) moved.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return changed();
      }
      case 'hide':
        b.hidden = !b.hidden;
        render();
        return changed();
      case 'remove':
        if (!confirm(`Delete the ${TYPES[b.type].name} section?`)) return;
        report.blocks.splice(i, 1);
        render();
        return changed();
      case 'add': {
        const nb = newBlock(btn.dataset.type);
        report.blocks.push(nb);
        dirty = true;
        render();
        const card = root().querySelector(`[data-b="${nb.id}"]`);
        if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        if (AUTO.includes(nb.type)) return save({ adopt: true });
        return changed();
      }
      case 'scope':
        if (b.data.scope === btn.dataset.scope) return;
        b.data.scope = btn.dataset.scope;
        b.data.rows = null;
        dirty = true;
        render();
        return save({ adopt: true });
      case 'refresh':
        return act(() => api.post(`/api/reports/admin/${report.id}/refresh`, { block_id: b.id }), 'Up to date.');
      case 'person': {
        const uid = Number(btn.dataset.user);
        const ids = b.data.user_ids;
        const k = ids.indexOf(uid);
        if (k >= 0) ids.splice(k, 1);
        else ids.push(uid);
        btn.setAttribute('aria-pressed', String(k < 0));
        return changed();
      }
      case 'img-remove':
        b.data.image_id = null;
        render();
        return changed();
      case 'delete':
        if (!confirm('Delete this report for good?')) return;
        try {
          clearTimeout(saveTimer);
          saveTimer = null;
          dirty = false;
          await api.del(`/api/reports/admin/${report.id}`);
          report = null;
          list = null;
          location.hash = 'reports';
        } catch (err) {
          msg = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
          render();
        }
        return;
      case 'schedule':
        scheduling = true;
        mode = 'edit';
        render();
        document.getElementById('rpeSchedule').scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      case 'sched-cancel':
        scheduling = false;
        return render();
      case 'sched-set': {
        const v = document.getElementById('rpeWhen').value;
        const at = v ? new Date(v) : null;
        if (!at || Number.isNaN(at.getTime())) return alert('Pick a date and time.');
        if (at.getTime() <= Date.now()) return alert('Pick a time in the future, or use Publish to post it now.');
        scheduling = false;
        return act(() => api.post(`/api/reports/admin/${report.id}/publish`, { at: at.toISOString() }), `Scheduled for ${fmt(at)}.`);
      }
      case 'unschedule':
        return act(() => api.post(`/api/reports/admin/${report.id}/unpublish`), 'Back to a draft.');
      case 'unpublish':
        if (!confirm('Take this report down? Players won’t see it until you publish it again (they won’t get a second notification).')) return;
        return act(() => api.post(`/api/reports/admin/${report.id}/unpublish`), 'Taken down. It’s a draft again.');
      case 'publish': {
        const n = report.audience || 0;
        const who = report.push_enabled
          ? (n ? `${n} player${n === 1 ? '' : 's'} will get a notification, and ` : 'Nobody has notifications on, but ')
          : '';
        if (!confirm(`Publish “${report.title}” now? ${who}${who ? 'everyone' : 'Everyone'} sees it next time they open the app.`)) return;
        return act(() => api.post(`/api/reports/admin/${report.id}/publish`), '‼️ Published. It’s live.');
      }
      case 'view':
        return ReportView.openById(report.id, { me: null }).catch((err) => alert(err.message));
      default:
    }
  }

  let bound = false;
  function bind() {
    if (bound) return;
    bound = true;
    root().addEventListener('input', onInput);
    root().addEventListener('change', onChange);
    root().addEventListener('click', onClick);
    bar().addEventListener('click', onClick);
    window.addEventListener('beforeunload', (e) => {
      if (report && pending()) {
        save();
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  return {
    // arg: '' for the list, or a report id for the editor.
    show(arg) {
      bind();
      if (report && pending()) save(); // from the editor back to the list
      document.body.classList.toggle('rpe-editing', !!arg);
      if (arg) showEditor(Number(arg));
      else showList();
    },
    // Leaving the screen: save what's there, hide the bar.
    leave() {
      if (report && pending()) save();
      report = null;
      document.body.classList.remove('rpe-editing');
      renderBar();
    },
    // The Commissioner home tile's line.
    async tileText() {
      const { reports } = await api.get('/api/reports/admin/all');
      const draft = reports.find((r) => r.status === 'draft');
      const sched = reports.find((r) => r.status === 'scheduled');
      const last = reports.find((r) => r.status === 'published');
      if (sched) return `Scheduled · publishes ${fmt(new Date(sched.publish_at), { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
      if (draft) return 'Draft in progress';
      if (last) return `Last posted ${fmt(dbDate(last.published_at), { weekday: 'short', month: 'short', day: 'numeric' })}`;
      return 'Write this week’s report';
    },
  };
})();
