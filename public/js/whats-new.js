// "What's new" pop-up: a few cards about the latest release, shown the first
// time a player opens the Picks page after an update. The last card has
// "Hide this next time" (ticked by default): ticked, this release won't pop
// up again; unticked, it shows again next time. The Settings page can turn
// the pop-up off for future updates, or open it any time.
//
// To announce a new release: replace WHATS_NEW below with a new `release`
// name (anything not used before) and its `date` and cards. Accounts created
// after `date` don't get the pop-up for it — it's all new to them.
// `commishCards` (optional) are shown to commissioners only, after the
// players' cards, tagged "For the commish".
const WN_ICON = {
  picks: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="4" width="15" height="17" rx="2.5"/><path d="M9 2.8h6v3H9z"/><path d="M8.5 13.2l2.4 2.4 4.6-4.8"/></svg>',
  board: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 3.5h9v5.5a4.5 4.5 0 0 1-9 0z"/><path d="M7.5 5.5H4.5a3 3 0 0 0 3.4 4.4M16.5 5.5h3a3 3 0 0 1-3.4 4.4"/><path d="M12 13.5v3.5M8 20.5h8M9.5 17h5"/></svg>',
  gear: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  bolt: '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg>',
  bell: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>',
};

const WHATS_NEW = {
  release: '2026-12',
  label: 'December update',
  date: '2026-12-22',
  cards: [
    {
      title: 'The commish’s weekly report',
      body: 'The commish’s weekly report now lives in the app: standings, <b class="wn-st">island picks 🏝️</b>, who’s hot and who’s not. React with an emoji, and catch up on old ones under Leaderboard → Reports.',
      art: `
        <div class="wn-rp"><span class="wn-rp-k">‼️ The commish’s report</span><span class="wn-rp-t">Weekly Report</span><span class="wn-rp-s">Week 16 · Dec 15–21</span></div>
        <div class="wn-reacts"><span class="on">🔥 4</span><span>😂 2</span><span>🥶 1</span><span>👀</span><span>🐐</span></div>`,
    },
    {
      title: 'Tabs along the bottom',
      body: 'Picks, Leaderboard and Settings now live in a bar along the bottom. Account is now <b>Settings</b>.',
      art: `
        <div class="wn-ghost" style="width:70%"></div><div class="wn-ghost"></div><div class="wn-ghost" style="width:55%"></div>
        <div class="wn-tabs"><span class="on"><i>${WN_ICON.picks}</i>Picks</span><span><i>${WN_ICON.board}</i>Leaderboard</span><span><i>${WN_ICON.gear}</i>Settings</span></div>`,
      artClass: 'bottom',
    },
    {
      title: 'A fresh Leaderboard',
      body: 'Medals for the top three, a last-place zone, and ▲▼ for who moved. Tap a player for their stats.',
      art: `
        <div class="wn-stand"><span class="medal m1 small">1</span>Player 1<span class="wn-r">142</span></div>
        <div class="wn-stand"><span class="medal m2 small">2</span>Player 2<span class="wn-up">▲1</span><span class="wn-r">138</span></div>
        <div class="wn-stand"><span class="medal m3 small">3</span>Player 3<span class="wn-dn">▼1</span><span class="wn-r">135</span></div>
        <div class="wn-stand last"><span class="wn-lr">7</span>Last place<span class="wn-r">118</span></div>`,
    },
    {
      title: 'Every week at a glance',
      body: 'Switch the Leaderboard to <b>By week</b> to see everyone’s points, week by week.',
      art: `
        <div class="wn-grid">
          <span class="hd"></span><span class="hd">W13</span><span class="hd">W14</span><span class="hd">W15</span><span class="hd">W16</span>
          <span class="nm">Player 1</span><span class="h-r2">28</span><span class="h-top">20</span><span class="h-g2">14</span><span class="h-top">13</span>
          <span class="nm">Player 2</span><span class="h-top">32</span><span class="h-r1">15</span><span class="h-r3">11</span><span class="h-g2">12</span>
          <span class="nm">Player 3</span><span class="h-g2">31</span><span class="h-n">16</span><span class="h-top">16</span><span class="h-r3">9</span>
        </div>`,
    },
    {
      title: 'Lock in, then talk trash',
      body: 'Lock in your pick to see everyone else’s, and who the league is still <b>waiting on</b>. Then tap the smiley to react to any pick, even your own.',
      art: `
        <div class="wn-row pend"><b>PHI</b><span class="wn-cap">Player 1, Player 2, you</span><span class="wn-r wn-reacts"><span class="on">🔥 2</span></span></div>
        <div class="wn-row"><b>HOU</b><span class="wn-cap">Player 3</span><span class="wn-r wn-reacts"><span>😭 1</span><span>🤡 3</span></span></div>
        <div class="wn-chips">Waiting on<span class="wn-chip">Player 4</span><span class="wn-chip">Player 5</span></div>`,
    },
    {
      title: 'Just the leagues you play',
      body: 'Not playing college basketball? Hide it in Settings → <b>League Visibility</b>.',
      art: `
        <div class="wn-swrow">NFL<span class="wn-sw on"></span></div>
        <div class="wn-swrow">NCAAF<span class="wn-sw on"></span></div>
        <div class="wn-swrow off">NCAAB<span class="wn-sw"></span></div>`,
    },
    {
      title: 'Notifications that matter',
      body: 'The weekly report now comes as a notification, and the commish can nudge you when you haven’t picked.',
      art: `
        <div class="wn-note"><img src="/icons/android-chrome-192x192.png" alt=""><span><b>‼️ Weekly Report</b><span>Week 16 is in the books. Who’s on an island?</span></span></div>
        <div class="wn-note"><img src="/icons/android-chrome-192x192.png" alt=""><span><b>The commissioner is waiting on your pick</b><span>HOU @ PHI · locks Sun 1:00 PM. Get your pick in!</span></span></div>`,
    },
  ],
  commishCards: [
    {
      title: 'Admin is now Commish',
      body: 'The Commish tab opens on this week’s slate, with a tile for each job. The Players page got a cleanup too.',
      art: `
        <div class="wn-weekcard"><span><span class="wn-cap">This week</span><b>NFL Week 16</b></span><span class="wn-tag2">Posted</span></div>
        <div class="wn-tile"><i></i>Slate<span class="wn-r">›</span></div>
        <div class="wn-tile"><i></i>Weekly report<span class="wn-r">›</span></div>
        <div class="wn-tile"><i></i>Auto-slate<span class="wn-r">›</span></div>`,
    },
    {
      title: 'Auto-slate and Quick-slate',
      body: 'Auto-slate builds each league’s slate on a schedule, then posts it or waits for your OK. <b class="wn-st">Quick-slate</b> fills one in with a tap.',
      art: `
        <div class="wn-row"><b>NFL</b><span class="wn-cap">Tue 9:00 AM</span><span class="wn-r wn-tag2">Posts itself</span></div>
        <div class="wn-row"><b>NCAAF</b><span class="wn-cap">Mon 8:00 PM</span><span class="wn-r wn-tag2 wait">Waits for you</span></div>
        <div class="wn-quick">${WN_ICON.bolt} Quick-slate</div>`,
    },
    {
      title: 'Write the weekly report',
      body: 'Standings, island picks and highlights fill themselves in; you add the trash talk, photos and GIFs. Publish now or schedule it.',
      art: `
        <div class="wn-sec"><i></i>Intro<span class="wn-r">↑ ↓ 👁</span></div>
        <div class="wn-sec"><i></i>Standings<span class="wn-r">↑ ↓ 👁</span></div>
        <div class="wn-sec hid"><i></i>Island picks 🏝️<span class="wn-r">hidden</span></div>
        <div class="wn-pubs"><span class="ghost">Schedule</span><span>Publish</span></div>`,
    },
    {
      title: 'Nudge a player',
      body: 'Tap a name in a game’s <b>Waiting on</b> list to send that player a reminder.',
      art: `
        <div class="wn-row"><b>HOU</b> @ <b>PHI</b><span class="wn-r wn-cap">locks 1:00 PM</span></div>
        <div class="wn-chips">Waiting on<span class="wn-chip sent">${WN_ICON.bell} Player 4 · sent</span><span class="wn-chip">${WN_ICON.bell} Player 5</span></div>`,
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
    // Commissioners also get the commish cards, after the players' ones.
    const commish = user && user.is_admin ? (WHATS_NEW.commishCards || []).map((c) => ({ ...c, commish: true })) : [];
    const cards = [...WHATS_NEW.cards, ...commish, { last: true }];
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
          ${c.commish ? '<div class="wn-for">For the commish</div>' : ''}
          <div class="wn-title${c.commish ? ' after-for' : ''}" id="wnTitle">${c.title}</div>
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
