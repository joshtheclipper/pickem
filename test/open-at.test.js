// node --test
const test = require('node:test');
const assert = require('node:assert');
const { chooseLeague, chooseCard } = require('../public/js/open-at.js');

const ALL = ['NFL', 'NCAAF', 'NCAAB'];
const SUN = 0, TUE = 2, SAT = 6;
const at = (h) => new Date(Date.UTC(2026, 11, 26, h)).toISOString();
const choose = (slate, day = TUE, opts = {}) => chooseLeague({ setting: 'smart', shown: ALL, slate, day, ...opts });

test('one league live wins, even over a sooner kickoff', () => {
  assert.equal(choose({ NFL: { live: 0, next: at(1) }, NCAAB: { live: 1 } }), 'NCAAB');
});
test('several live: Saturday NCAAF, Sunday NFL, else most live, else tab order', () => {
  const s = { NFL: { live: 1 }, NCAAF: { live: 1 }, NCAAB: { live: 5 } };
  assert.equal(choose(s, SAT), 'NCAAF');
  assert.equal(choose(s, SUN), 'NFL');
  assert.equal(choose(s, TUE), 'NCAAB');
  assert.equal(choose({ NCAAF: { live: 2 }, NCAAB: { live: 2 } }), 'NCAAF');
});
test('NFL games on a Saturday with no college football', () => {
  assert.equal(choose({ NFL: { live: 1 }, NCAAF: { live: 0, next: at(20) } }, SAT), 'NFL');
  assert.equal(choose({ NFL: { live: 0, next: at(18) }, NCAAF: { live: 0, last: at(1) } }, SAT), 'NFL');
});
test('nothing live: next kickoff, the day breaking a tie', () => {
  const s = { NFL: { next: at(20) }, NCAAF: { next: at(20) }, NCAAB: { next: at(19) } };
  assert.equal(choose(s), 'NCAAB');
  s.NCAAB.next = at(21);
  assert.equal(choose(s, SAT), 'NCAAF');
  assert.equal(choose(s, SUN), 'NFL');
});
test('nothing left: the league that played last; no games: the first tab', () => {
  assert.equal(choose({ NFL: { last: at(1) }, NCAAF: { last: at(5) }, NCAAB: {} }), 'NCAAF');
  assert.equal(choose({ NFL: {}, NCAAF: null }), 'NFL');
  assert.equal(choose(null), 'NFL'); // the lookup failed
});
test('hidden leagues never open; a fixed league does unless hidden', () => {
  const s = { NFL: { live: 1 }, NCAAF: { live: 3 }, NCAAB: { next: at(9) } };
  assert.equal(choose(s, SAT, { shown: ['NFL', 'NCAAB'] }), 'NFL');
  assert.equal(choose(s, SAT, { setting: 'NCAAB' }), 'NCAAB');
  assert.equal(choose(s, SAT, { setting: 'NCAAB', shown: ['NFL', 'NCAAF'] }), 'NCAAF');
});

const g = (gameId, status, h) => ({ gameId, status, start_time: at(h) });
const now = new Date(at(20));
test('card: first live game, even with finals after it', () => {
  assert.equal(chooseCard([g(1, 'final', 13), g(2, 'in_progress', 13), g(3, 'final', 14), g(4, 'in_progress', 17)], now), 1);
});
test('card: past kickoff counts as live, but not a postponed game', () => {
  assert.equal(chooseCard([g(1, 'final', 13), g(2, 'scheduled', 20), g(3, 'scheduled', 23)], now), 1);
  assert.equal(chooseCard([g(1, 'scheduled', 1), g(2, 'final', 13), g(3, 'scheduled', 23)], now), 1);
});
test('card: last finished (its first card), or none started', () => {
  assert.equal(chooseCard([g(1, 'final', 13), g(2, 'final', 16), g(2, 'final', 16), g(3, 'scheduled', 23)], now), 1);
  assert.equal(chooseCard([g(1, 'scheduled', 23)], now), -1);
  assert.equal(chooseCard([], now), -1);
});
