const test = require('node:test');
const assert = require('node:assert/strict');
const { chartColors, contrast, apart, BACKGROUND } = require('../public/js/team-colors');

const T = {
  CHI: { color: '0b1c3a', alt: 'e64100' }, KC: { color: 'e31837', alt: 'ffb612' }, SF: { color: 'aa0000', alt: 'b3995d' },
  NYJ: { color: '115740', alt: 'ffffff' }, PIT: { color: '000000', alt: 'ffb612' }, WAKE: { color: '2c2a29', alt: '2c2a29' },
  NEB: { color: 'e31937', alt: 'ffffff' }, UTAH: { color: 'be0000', alt: 'ffffff' }, NONE: { color: null, alt: null },
};

test('the primary color is used when it can be seen, the second when not', () => {
  assert.equal(chartColors(T.KC, T.CHI, 'light').home, '#0b1c3a');
  assert.equal(chartColors(T.KC, T.CHI, 'dark').home, '#e64100');
  assert.equal(chartColors(T.CHI, T.PIT, 'dark').home, '#ffb612');
});

test('a dark primary with a white second color is lightened, not turned white', () => {
  const { home } = chartColors(T.KC, T.NYJ, 'dark');
  assert.notEqual(home, '#ffffff');
  assert.notEqual(home, '#115740');
});

test('every pairing shows on both themes and the teams can be told apart', () => {
  for (const theme of ['dark', 'light']) {
    for (const [a, away] of Object.entries(T)) {
      for (const [h, home] of Object.entries(T)) {
        if (a === h) continue;
        const c = chartColors(away, home, theme);
        for (const side of ['away', 'home']) assert.ok(contrast(c[side].slice(1), BACKGROUND[theme]) >= 2.5, `${a}@${h} ${theme} ${side} ${c[side]}`);
        assert.ok(apart(c.away.slice(1), c.home.slice(1)) >= 90, `${a}@${h} ${theme} ${JSON.stringify(c)}`);
      }
    }
  }
});

test('two navy teams on the light theme: the away one gets a darker shade of its gold, not grey', () => {
  const { away, home } = chartColors({ color: '003594', alt: 'ffd100' }, { color: '002a5c', alt: '69be28' }, 'light');
  assert.equal(home, '#002a5c');
  const [r, , b] = [1, 3, 5].map((i) => parseInt(away.slice(i, i + 2), 16));
  assert.ok(r - b > 100, away);
});
