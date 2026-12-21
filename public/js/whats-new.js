// "What's new" pop-up: a few cards about the latest release, shown the first
// time a player opens the Picks page after an update. The last card has
// "Hide this next time" (ticked by default): ticked, this release won't pop
// up again; unticked, it shows again next time. The Account page can turn
// the pop-up off for future updates, or open it any time.
//
// To announce a new release: replace WHATS_NEW below with a new `release`
// name (anything not used before) and its `date` and cards. Accounts created
// after `date` don't get the pop-up for it — it's all new to them.
const WHATS_NEW = {
  release: '2026-11',
  label: 'November update',
  date: '2026-11-29',
  cards: [
    {
      title: 'Games in kickoff order',
      body: 'Straight picks and spread picks now sit together in one list, in the order they kick off. Each card is tagged <b class="wn-st">Straight</b> or <b class="wn-sp">Spread</b>.',
      art: `
        <div class="wn-row"><span>Sun 1:00 PM</span>·<span class="wn-st">Straight</span><span class="wn-r"><b>NYG</b> @ <b>IND</b></span></div>
        <div class="wn-row"><span>Sun 1:00 PM</span>·<span class="wn-sp">Spread</span><span class="wn-r"><b>HOU -6.5</b></span></div>
        <div class="wn-row"><span>Sun 4:05 PM</span>·<span class="wn-st">Straight</span><span class="wn-r"><b>NE</b> @ <b>LAC</b></span></div>`,
    },
    {
      title: 'See where every pick stands',
      body: 'Your pick shows light green. An open lock means it isn’t locked in yet, a closed lock means it is. When the game’s final it turns green with a check, or red with an ✕.',
      art: `
        <div class="wn-row pend"><b>NYG</b><span class="wn-cap">Picked</span><span class="wn-r wn-tk">${'<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.6-1.7"/></svg>'}</span></div>
        <div class="wn-row pend"><b>JAX</b><span class="wn-cap">Locked in</span><span class="wn-r wn-tk">${'<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>'}</span></div>
        <div class="wn-row won"><b>LAR</b><span class="wn-cap">Right</span><span class="wn-r wn-tk">${'<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'}</span></div>
        <div class="wn-row lost"><b>DEN</b><span class="wn-cap">Wrong</span><span class="wn-r wn-tk">${'<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'}</span></div>`,
    },
    {
      title: 'Follow live football',
      body: 'Live NFL and college football cards show who has the ball and the down &amp; distance, and light up red in the red zone. Scores update every 30 seconds.',
      art: `
        <div class="wn-row"><b>BAL</b><span class="wn-ball">${'<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="12" rx="10" ry="6.2" transform="rotate(-35 12 12)" fill="currentColor"/><path d="M9.2 14.8l5.6-5.6M10.3 11.5l1.3 1.3M12 9.8l1.3 1.3M8.6 13.2l1.3 1.3" stroke="var(--surface2)" stroke-width="1.4" stroke-linecap="round"/></svg>'}</span><span class="wn-r"><b>10</b></span></div>
        <div class="wn-row pend"><b>HOU</b><span class="wn-r"><b>14</b></span></div>
        <div class="wn-sit"><b>1st &amp; Goal</b><span>at HOU 4</span><span class="wn-rz">Red zone</span></div>`,
    },
    {
      title: 'Matchups, week by week',
      body: 'Tap a game’s matchup icon to see both teams’ results lined up by week, newest first, with byes marked. College basketball groups them by week with each game’s date.',
      art: `
        <div class="wn-search"><span><b>Week 12</b> · this game</span><span>Search this matchup ↗</span></div>
        <div class="wn-wk"><span>11</span><span><i class="W">W</i>27-24</span><span><i class="L">L</i>9-26</span></div>
        <div class="wn-wk"><span>10</span><span><i class="L">L</i>12-31</span><span><i class="L">L</i>22-24</span></div>
        <div class="wn-wk"><span>7</span><span><i class="L">L</i>25-28</span><span><i class="W">W</i>28-25</span></div>
        <div class="wn-wk"><span>6</span><span><i class="L">L</i>19-26</span><span><em>Bye</em></span></div>`,
      artClass: 'top',
    },
    {
      title: 'Search this matchup',
      body: 'At the top of every matchup, tap <b class="wn-st">Search this matchup</b> to look the game up on Google in a new tab: previews, injuries, odds and more.',
      art: `
        <div class="wn-search wn-search-big"><span><b>Week 12</b> · this game</span><span>Search this matchup ${'<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>'}</span></div>
        <div class="wn-arrow">${'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg>'}</div>
        <div class="wn-google">${'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>'}<span>New York Jets matchup against Miami Dolphins</span></div>`,
    },
    {
      title: 'Swipe between leagues',
      body: 'Swipe left or right on your picks to jump between NFL, NCAAF and NCAAB. Each league remembers where you left off.',
      art: '<div class="wn-swipecard"></div><div class="wn-finger"></div><div class="wn-trail"></div><div class="wn-pill">NCAAF ›</div>',
    },
  ],
};

const WhatsNew = (() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const CHECK = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  let el = null;

  // Should this player see the pop-up now? Not if they've switched it off,
  // hid this release, or signed up after it came out.
  function due(user) {
    if (!user || !user.whats_new_auto || user.whats_new_seen === WHATS_NEW.release) return false;
    const joined = user.created_at ? new Date(`${user.created_at.replace(' ', 'T')}Z`) : null;
    return !joined || joined < new Date(`${WHATS_NEW.date}T00:00:00Z`);
  }

  function maybeShow(user) {
    if (due(user)) open({ user });
  }

  // Opens the pop-up. `user` is updated in place when the player hides it.
  function open({ user = null } = {}) {
    if (el) return;
    const cards = [...WHATS_NEW.cards, { last: true }];
    let step = 0;
    let hide = true;

    el = document.createElement('div');
    el.className = 'wn-wrap';
    el.innerHTML = `
      <div class="wn-scrim"></div>
      <div class="wn" role="dialog" aria-modal="true" aria-labelledby="wnTitle">
        <div class="wn-top">
          <span class="wn-tag">What’s new</span><span class="wn-when">${WHATS_NEW.label}</span>
          <button type="button" class="wn-x" aria-label="Close"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        </div>
        <div class="wn-slide"></div>
        <div class="wn-dots"></div>
        <div class="wn-btns"></div>
        <div class="wn-hint">Swipe or tap Next · ${cards.length} cards</div>
      </div>`;
    document.body.appendChild(el);
    document.body.classList.add('wn-open');
    const slide = el.querySelector('.wn-slide');
    const dots = el.querySelector('.wn-dots');
    const btns = el.querySelector('.wn-btns');

    const close = () => {
      if (hide) {
        api.post('/api/auth/whats-new', { seen: WHATS_NEW.release }).catch(() => {});
        if (user) user.whats_new_seen = WHATS_NEW.release;
      }
      document.removeEventListener('keydown', onKey);
      el.classList.add('closing');
      setTimeout(() => { el.remove(); el = null; document.body.classList.remove('wn-open'); }, reduce.matches ? 0 : 180);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
      if (e.key === 'ArrowRight') go(step + 1);
      if (e.key === 'ArrowLeft') go(step - 1);
    };
    document.addEventListener('keydown', onKey);

    const render = (from = 0) => {
      const c = cards[step];
      slide.innerHTML = c.last
        ? `
          <div class="wn-art done"><div class="wn-big">You’re all set</div><div class="wn-cap">Good luck this week</div></div>
          <div class="wn-title" id="wnTitle">That’s everything</div>
          <button type="button" class="wn-hide" role="checkbox" aria-checked="${hide}">
            <span class="wn-box${hide ? ' on' : ''}">${hide ? CHECK : ''}</span>
            <span><span class="wn-hide-t">Hide this next time</span><span class="wn-hide-d">You can see it again in Settings → What’s new</span></span>
          </button>`
        : `
          <div class="wn-art${c.artClass ? ` ${c.artClass}` : ''}" aria-hidden="true">${c.art}</div>
          <div class="wn-title" id="wnTitle">${c.title}</div>
          <p class="wn-body">${c.body}</p>`;
      if (from && !reduce.matches) {
        slide.classList.remove('from-left', 'from-right');
        void slide.offsetWidth;
        slide.classList.add(from > 0 ? 'from-right' : 'from-left');
      }
      const hideBtn = slide.querySelector('.wn-hide');
      if (hideBtn) hideBtn.addEventListener('click', () => { hide = !hide; render(); });
      dots.innerHTML = cards.map((_, i) => `<button type="button" class="wn-dot${i === step ? ' on' : ''}" aria-label="Card ${i + 1}"></button>`).join('');
      dots.querySelectorAll('.wn-dot').forEach((d, i) => d.addEventListener('click', () => go(i)));
      const last = step === cards.length - 1;
      btns.innerHTML = `${step > 0 ? '<button type="button" class="wn-btn ghost" data-go="-1">Back</button>' : ''}`
        + `<button type="button" class="wn-btn go" data-go="${last ? 'close' : '1'}">${last ? 'Got it' : 'Next'}</button>`;
      btns.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => (b.dataset.go === 'close' ? close() : go(step + Number(b.dataset.go)))));
      el.querySelector('.wn-hint').style.visibility = step === 0 ? '' : 'hidden';
    };
    const go = (i) => {
      if (i < 0 || i >= cards.length || i === step) return;
      const dir = i > step ? 1 : -1;
      step = i;
      render(dir);
    };

    // Swipe the card left/right to move between cards.
    let sx = null;
    let sy = null;
    slide.addEventListener('pointerdown', (e) => { sx = e.clientX; sy = e.clientY; });
    slide.addEventListener('pointerup', (e) => {
      if (sx === null) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      sx = null;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) go(step + (dx < 0 ? 1 : -1));
    });
    slide.addEventListener('pointercancel', () => { sx = null; });

    el.querySelector('.wn-x').addEventListener('click', close);
    render();
    el.querySelector('.wn-btn.go').focus({ preventScroll: true });
  }

  return { maybeShow, open, release: WHATS_NEW.release };
})();
