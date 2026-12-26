// Where the Picks page opens: which league's tab, and which card to scroll
// to. Pure functions, used by index.html (and testable on their own).
const OpenAt = (() => {
  // A game past its kickoff that ESPN hasn't marked as started counts as
  // live for this long, so a postponed one doesn't count forever.
  const LATE_START_MS = 6 * 60 * 60 * 1000;

  // When several leagues are live (or kick off together), the one that owns
  // the day wins: college football on Saturday, the NFL on Sunday.
  const DAY_LEAGUE = { 0: 'NFL', 6: 'NCAAF' };

  // setting: 'smart' or a league (the Settings page's Default league).
  // shown: the leagues with a tab, in tab order. slate: per league,
  // { live: games on now, next: next kickoff, last: latest kickoff already
  // played } from /api/games/current-week, times as ISO strings or null.
  // day: 0 (Sunday) to 6, where the player is.
  function chooseLeague({ setting, shown, slate, day }) {
    if (shown.includes(setting)) return setting;
    const info = (lg) => (slate && slate[lg]) || {};
    const pick = (list) => (list.includes(DAY_LEAGUE[day]) ? DAY_LEAGUE[day] : list[0]);
    // The leagues that share the best value of `of`, in tab order.
    const best = (list, of) => {
      const top = Math.max(...list.map(of));
      return list.filter((lg) => of(lg) === top);
    };

    const live = shown.filter((lg) => info(lg).live > 0);
    if (live.includes(DAY_LEAGUE[day])) return DAY_LEAGUE[day];
    if (live.length) return best(live, (lg) => info(lg).live)[0];

    const next = shown.filter((lg) => info(lg).next);
    if (next.length) return pick(best(next, (lg) => -new Date(info(lg).next)));

    const last = shown.filter((lg) => info(lg).last);
    if (last.length) return pick(best(last, (lg) => +new Date(info(lg).last)));

    return shown[0];
  }

  // items: the cards in list (kickoff) order, { gameId, status, start_time }.
  // Returns the index of the first live game, else of the last finished one
  // (so what's still to come sits right below it), else -1: nothing has
  // started. A game with two cards (straight and spread) gives its first.
  function chooseCard(items, now) {
    const live = items.findIndex((g) => {
      if (g.status === 'in_progress') return true;
      const since = now - new Date(g.start_time);
      return g.status === 'scheduled' && since >= 0 && since < LATE_START_MS;
    });
    if (live >= 0) return live;
    const finals = items.filter((g) => g.status === 'final');
    if (!finals.length) return -1;
    const { gameId } = finals[finals.length - 1];
    return items.findIndex((g) => g.gameId === gameId);
  }

  return { chooseLeague, chooseCard };
})();
if (typeof module !== 'undefined') module.exports = OpenAt;
