// Weekly reports, as players see them. One renderer for the pop-up after a
// report is published, the Leaderboard's Reports view, and the live
// preview in the commissioner's editor (admin.html), so all three match.
// Uses api.js's globals: api, escapeHtml, avatarHtml.
//
// A report comes from /api/reports/:id (services/reports.js present()):
// { id, number, title, subtitle, blocks, people, images, reactions,
//   author_id, published_at, edited_at, status }.
const ReportView = (() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const ICON = {
    x: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    check: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    cross: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    clock: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    crown: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" aria-hidden="true"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"/></svg>',
    up: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 17l6-6 4 4 6-7"/><path d="M15 8h5v5"/></svg>',
    down: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7l6 6 4-4 6 7"/><path d="M15 16h5v-5"/></svg>',
    flame: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c1 4 5 6 5 11a5 5 0 0 1-10 0c0-2.5 1.5-4 2.5-5 .3 2 1.5 3 2.5 3-1-3 0-6 0-9z"/></svg>',
    snow: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 2v20M3.5 7l17 10M20.5 7l-17 10M9.5 3.5L12 6l2.5-2.5M9.5 20.5L12 18l2.5 2.5"/></svg>',
    anchor: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="2.2"/><path d="M12 7.2V21M5 13a7 7 0 0 0 14 0M8.5 10.5h7"/></svg>',
    mic: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
  };
  const HIGHLIGHT_ICON = { top_scorer: 'crown', climber: 'up', faller: 'down', hot: 'flame', cold: 'snow', last: 'anchor' };

  const ordinal = (n) => {
    const t = n % 100;
    return `${n}${t >= 11 && t <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'}`;
  };
  const dbDate = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`) : null);
  const names = (list) =>
    list.length <= 2 ? list.join(' & ') : `${list.slice(0, -1).join(', ')} & ${list[list.length - 1]}`;

  // Plain text with **bold** and *italic*; blank lines make paragraphs.
  function richText(s) {
    const fmt = (t) =>
      escapeHtml(t)
        .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
        .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<i>$2</i>')
        .replace(/\n/g, '<br>');
    return String(s || '')
      .trim()
      .split(/\n\s*\n/)
      .map((p) => `<p>${fmt(p.trim())}</p>`)
      .join('');
  }

  const person = (report, id) => (report.people && report.people[id]) || { user_id: id, username: 'Someone', avatar_v: null };

  function sectionHead(title, sub, icon) {
    return `<div class="rp-sec-head">${icon ? `<span class="rp-sec-ic">${icon}</span>` : ''}<span class="rp-sec-t">${title}</span>${sub ? `<span class="rp-sec-s">${sub}</span>` : ''}</div>`;
  }

  // ---------- Blocks ----------

  function textBlock(b) {
    if (!b.data.body.trim() && !b.data.heading.trim()) return '';
    return `<section class="rp-block rp-textblock">
      ${b.data.heading.trim() ? sectionHead(escapeHtml(b.data.heading.trim())) : ''}
      ${b.data.body.trim() ? `<div class="rp-text">${richText(b.data.body)}</div>` : ''}
    </section>`;
  }

  const SCOPE_LABEL = { overall: 'Overall', NFL: 'NFL', NCAAF: 'NCAAF', NCAAB: 'NCAAB' };
  function standingsBlock(b, report, me) {
    const rows = b.data.rows || [];
    if (!rows.length) return '';
    const graded = rows.some((r) => r.graded > 0);
    const body = rows
      .map((r, i) => {
        const rank = graded && i < 3
          ? `<span class="medal m${i + 1}" role="img" aria-label="${ordinal(i + 1)} place">${i + 1}</span>`
          : `<span class="rp-rank">${r.rank}</span>`;
        const move = r.move > 0 ? `<span class="rp-move up" title="Up ${r.move}">▲${r.move}</span>`
          : r.move < 0 ? `<span class="rp-move down" title="Down ${-r.move}">▼${-r.move}</span>` : '';
        const you = me && r.user_id === me ? ' is-you' : '';
        return `<div class="rp-st-row${you}">
            <span class="rp-st-rank">${rank}</span>
            <span class="rp-st-who">${avatarHtml(r, 28)}<span class="rp-st-name">${escapeHtml(r.username)}</span>${move}</span>
            <span class="rp-st-pts num">${r.points}</span>
          </div>`;
      })
      .join('');
    return `<section class="rp-block">
      ${sectionHead('Standings', SCOPE_LABEL[b.data.scope] || '')}
      <div class="rp-card rp-standings">
        <div class="rp-st-row rp-st-head"><span>#</span><span>Player</span><span>Pts</span></div>
        ${body}
      </div>
    </section>`;
  }

  function islandsBlock(b, report) {
    const items = b.data.items.filter((it) => it.include !== false);
    if (!items.length) return '';
    const byUser = new Map();
    for (const it of items) {
      if (!byUser.has(it.user_id)) byUser.set(it.user_id, []);
      byUser.get(it.user_id).push(it);
    }
    const won = items.filter((it) => it.result === 'won').length;
    const groups = [...byUser.entries()]
      .map(([uid, list]) => {
        const p = person(report, uid);
        const chips = list
          .map((it) => {
            const cls = it.result || 'open';
            const mark = it.result === 'won' ? ICON.check : it.result === 'lost' ? ICON.cross : ICON.clock;
            const tip = it.result === 'won' ? 'Hit' : it.result === 'lost' ? 'Missed' : 'Not decided yet';
            return `<span class="rp-isl-chip ${cls}" title="${tip}${it.against ? ` · alone against ${it.against}` : ''}"><span class="rp-isl-mark">${mark}</span>${escapeHtml(it.label)}</span>`;
          })
          .join('');
        return `<div class="rp-isl-row">
            <div class="rp-isl-who">${avatarHtml(p, 26)}<span>${escapeHtml(p.username)}</span></div>
            <div class="rp-isl-chips">${chips}</div>
          </div>`;
      })
      .join('');
    const graded = items.filter((it) => it.result).length;
    return `<section class="rp-block">
      ${sectionHead('Island picks 🏝️', graded ? `${won} of ${graded} hit` : 'Alone against the field')}
      <div class="rp-card rp-islands">${groups}</div>
    </section>`;
  }

  function highlightsBlock(b, report) {
    const items = b.data.items.filter((it) => it.include !== false);
    if (!items.length) return '';
    const rows = items
      .map((it) => {
        const faces = (it.user_ids || []).slice(0, 3).map((id) => avatarHtml(person(report, id), 26)).join('');
        return `<div class="rp-hl-row k-${it.kind}">
            <span class="rp-hl-ic">${ICON[HIGHLIGHT_ICON[it.kind]] || ICON.mic}</span>
            <span class="rp-hl-t">${escapeHtml(it.text)}</span>
            ${faces ? `<span class="rp-hl-faces">${faces}</span>` : ''}
          </div>`;
      })
      .join('');
    return `<section class="rp-block">
      ${sectionHead('Around the league')}
      <div class="rp-card rp-highlights">${rows}</div>
    </section>`;
  }

  function propsUpBlock(b, report) {
    const people = (b.data.user_ids || []).map((id) => person(report, id));
    if (!people.length) return '';
    const faces = people.slice(0, 4).map((p) => avatarHtml(p, 40)).join('');
    return `<section class="rp-block">
      <div class="rp-propsup">
        <div class="rp-propsup-faces">${faces}</div>
        <div class="rp-propsup-main">
          <div class="rp-propsup-k">Prop pickers</div>
          <div class="rp-propsup-t"><b>${escapeHtml(names(people.map((p) => p.username)))}</b>${b.data.message ? `, ${escapeHtml(b.data.message)}` : ''}</div>
        </div>
      </div>
    </section>`;
  }

  function imageBlock(b, report) {
    if (!b.data.image_id) return '';
    const dim = (report.images && report.images[b.data.image_id]) || {};
    const size = dim.width && dim.height ? ` width="${dim.width}" height="${dim.height}"` : '';
    return `<section class="rp-block">
      <figure class="rp-figure">
        <img src="/api/reports/images/${b.data.image_id}" alt="${escapeHtml(b.data.caption || '')}"${size} loading="lazy">
        ${b.data.caption ? `<figcaption>${escapeHtml(b.data.caption)}</figcaption>` : ''}
      </figure>
    </section>`;
  }

  const RENDER = { text: textBlock, standings: standingsBlock, islands: islandsBlock, highlights: highlightsBlock, props_up: propsUpBlock, image: imageBlock };

  // ---------- The whole report ----------

  function reactionsHtml(report, interactive) {
    const list = report.reactions || [];
    const btns = list
      .map((r) => `<button type="button" class="rp-react-btn${r.mine ? ' mine' : ''}" data-emoji="${r.emoji}" aria-pressed="${r.mine}" ${interactive ? '' : 'disabled'} aria-label="${r.emoji} ${r.count}">
          <span class="rp-react-e">${r.emoji}</span>${r.count ? `<span class="rp-react-n">${r.count}</span>` : ''}
        </button>`)
      .join('');
    const who = list
      .filter((r) => r.count)
      .map((r) => `<span><span class="rp-react-e">${r.emoji}</span> ${escapeHtml(names(r.names))}</span>`)
      .join('');
    return `<footer class="rp-react">
      <div class="rp-react-k">React</div>
      <div class="rp-react-row">${btns}</div>
      ${who ? `<div class="rp-react-who">${who}</div>` : ''}
    </footer>`;
  }

  // me: the signed-in player's id, to mark their standings row.
  // interactive: reactions can be tapped (not in the editor's preview).
  function html(report, { me = null, interactive = true } = {}) {
    const author = report.author_id ? person(report, report.author_id) : null;
    const when = dbDate(report.published_at);
    const whenText = when
      ? when.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
      : report.status === 'scheduled' && report.publish_at
      ? `Publishes ${new Date(report.publish_at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
      : 'Draft';
    const blocks = (report.blocks || [])
      .filter((b) => !b.hidden && RENDER[b.type])
      .map((b) => RENDER[b.type](b, report, me))
      .join('');
    return `<article class="rp">
      <header class="rp-hero">
        <div class="rp-hero-top">
          <span class="rp-kicker"><span aria-hidden="true">‼️</span> The commish’s report</span>
          ${report.number ? `<span class="rp-no">No. ${report.number}</span>` : ''}
        </div>
        <h1 class="rp-title">${escapeHtml(report.title || 'Weekly Report')}</h1>
        ${report.subtitle ? `<div class="rp-sub">${escapeHtml(report.subtitle)}</div>` : ''}
        ${author ? `<div class="rp-by">${avatarHtml(author, 30)}<span class="rp-by-main"><span class="rp-by-name">${escapeHtml(author.username)}</span><span class="rp-by-when">Commissioner · ${escapeHtml(whenText)}${report.edited_at ? ' · edited' : ''}</span></span></div>` : ''}
      </header>
      <div class="rp-body">${blocks || '<div class="rp-empty">Nothing in this report yet.</div>'}</div>
      ${report.status === 'published' || !interactive ? reactionsHtml(report, interactive && report.status === 'published') : ''}
    </article>`;
  }

  // Reaction taps inside `root` (a rendered report). Redraws just the
  // footer with the server's answer.
  function bindReactions(root, report) {
    root.addEventListener('click', async (e) => {
      const btn = e.target.closest('.rp-react-btn');
      if (!btn || btn.disabled || !root.contains(btn)) return;
      btn.disabled = true;
      try {
        const { reactions } = await api.post(`/api/reports/${report.id}/react`, { emoji: btn.dataset.emoji });
        report.reactions = reactions;
        const footer = root.querySelector('.rp-react');
        if (footer) footer.outerHTML = reactionsHtml(report, true);
        const again = root.querySelector(`.rp-react-btn[data-emoji="${btn.dataset.emoji}"]`);
        if (again && again.classList.contains('mine') && !reduce.matches) again.classList.add('pop');
      } catch (err) {
        btn.disabled = false;
      }
    });
  }

  // ---------- Full-screen sheet ----------

  let el = null;

  // Opens a report over the page. markSeen: it's the pop-up, so closing it
  // tells the server not to pop it up again.
  function open(report, { me = null, markSeen = false, onClose = null } = {}) {
    if (el) return;
    el = document.createElement('div');
    el.className = 'rp-wrap';
    el.innerHTML = `
      <div class="rp-scrim"></div>
      <div class="rp-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(report.title || 'Weekly Report')}">
        <div class="rp-sheet-bar">
          <span class="rp-sheet-k">Weekly report</span>
          <button type="button" class="rp-x" aria-label="Close">${ICON.x}</button>
        </div>
        <div class="rp-sheet-scroll">${html(report, { me })}
          <button type="button" class="rp-done">Done</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    document.body.classList.add('rp-open');
    bindReactions(el, report);

    const close = () => {
      if (!el) return;
      if (markSeen) api.post(`/api/reports/${report.id}/seen`).catch(() => {});
      document.removeEventListener('keydown', onKey);
      const node = el;
      el = null;
      node.classList.add('closing');
      setTimeout(() => {
        node.remove();
        document.body.classList.remove('rp-open');
        if (onClose) onClose();
      }, reduce.matches ? 0 : 200);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    el.querySelector('.rp-x').addEventListener('click', close);
    el.querySelector('.rp-done').addEventListener('click', close);
    el.querySelector('.rp-scrim').addEventListener('click', close);
    el.querySelector('.rp-x').focus({ preventScroll: true });
  }

  async function openById(id, opts = {}) {
    const { report } = await api.get(`/api/reports/${id}`);
    open(report, opts);
    return report;
  }

  return { html, open, openById, bindReactions, richText, isOpen: () => !!el };
})();
