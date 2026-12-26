const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeGameStats, shortPlayText } = require('../services/espn');

// Trimmed-down ESPN game summaries: only the fields we read.
const comp = (homeAway, id, abbreviation, score, line) => ({
  homeAway, id, score, team: { id, abbreviation }, linescores: line.map((displayValue) => ({ displayValue })),
});
const box = (id, stats) => ({ team: { id }, statistics: Object.entries(stats).map(([name, displayValue]) => ({ name, displayValue })) });
const leader = (name, shortName, value, summary) => ({ name, leaders: [{ athlete: { shortName }, mainStat: { value }, summary }] });
const play = (id, teamId, period, awayScore, homeScore) => ({
  id, team: { id: teamId }, period: { number: period }, clock: { displayValue: '3:27' }, text: 'A score ', awayScore, homeScore,
});

const nfl = (over = {}) => ({
  header: { competitions: [{
    status: { type: { state: 'post' } },
    competitors: [comp('home', '3', 'CHI', '21', ['7', '0', '7', '7']), comp('away', '9', 'GB', '19', ['0', '10', '0', '9'])],
  }] },
  boxscore: { teams: [
    box('9', { totalYards: '297', thirdDownEff: '6-11', redZoneAttempts: '1-3', turnovers: '2', possessionTime: '23:41' }),
    box('3', { totalYards: '230', thirdDownEff: '5-14', redZoneAttempts: '3-3', turnovers: '1', possessionTime: '36:19' }),
  ] },
  scoringPlays: [play('p1', '3', 1, 0, 7), play('p3', '9', 2, 7, 7)],
  winprobability: [0.6, 0.75, 0.7, 0.5, 1].map((homeWinPercentage, i) => ({ homeWinPercentage, tiePercentage: 0, playId: `p${i}` })),
  leaders: [{ team: { id: '3' }, leaders: [leader('passingYards', 'C. Williams', '120', '17/28, 1 TD')] },
    { team: { id: '9' }, leaders: [leader('passingYards', 'J. Love', '270', '21/37, 2 TD, 2 INT')] }],
  ...over,
});
const game = { league: 'NFL', home_team_abbr: 'CHI', away_team_abbr: 'GB' };
const stat = (out, label) => out.stats.find((s) => s.label === label);

test('football: stats, scoring, chance to win and leaders on our sides', () => {
  const out = normalizeGameStats(nfl(), game);
  assert.deepEqual(out.periods, { away: [0, 10, 0, 9], home: [7, 0, 7, 7] });
  assert.deepEqual(out.score, { away: 19, home: 21 });
  assert.equal(stat(out, 'Total yards').away, '297');
  assert.equal(stat(out, '3rd down').away, '6/11');
  assert.equal(stat(out, 'Possession').homeN, 36 * 60 + 19);
  assert.equal(stat(out, 'Turnovers').lowerWins, true);
  assert.deepEqual(out.scoring[1], { period: 2, clock: '3:27', side: 'away', text: 'A score', away: 7, home: 7 });
  assert.deepEqual(out.winProb.scores, [[0.25, 75], [0.75, 50]]);
  assert.deepEqual(out.winProb.points.at(-1).slice(0, 2), [1, 100]);
  assert.deepEqual(out.leaders, [{ label: 'Passing yards',
    away: { name: 'J. Love', value: '270', detail: '21/37, 2 TD, 2 INT' },
    home: { name: 'C. Williams', value: '120', detail: '17/28, 1 TD' } }]);
});

test('before kickoff there are no stats (the feed holds season averages)', () => {
  const data = nfl();
  data.header.competitions[0].status.type.state = 'pre';
  assert.equal(normalizeGameStats(data, game), null);
  assert.equal(normalizeGameStats({}, game), null);
});

test('sides ESPN swapped after we saved the game are swapped back', () => {
  const out = normalizeGameStats(nfl(), { ...game, home_team_abbr: 'GB', away_team_abbr: 'CHI' });
  assert.deepEqual(out.score, { away: 21, home: 19 });
  assert.equal(stat(out, 'Total yards').home, '297');
  assert.equal(out.scoring[0].side, 'away');
  assert.deepEqual([out.scoring[0].away, out.scoring[0].home], [7, 0]);
  assert.deepEqual(out.winProb.points[1].slice(0, 2), [0.25, 25]);
  assert.equal(out.leaders[0].home.name, 'J. Love');
});

test('team colors come through on our sides, bad ones dropped', () => {
  const data = nfl();
  Object.assign(data.header.competitions[0].competitors[0].team, { color: '0B1C3A', alternateColor: 'red;x' });
  assert.deepEqual(normalizeGameStats(data, game).colors, { away: { color: null, alt: null }, home: { color: '0b1c3a', alt: null } });
});

test('overtime periods are kept', () => {
  const data = nfl();
  data.header.competitions[0].competitors.forEach((c) => c.linescores.push({ displayValue: '3' }, { displayValue: '6' }));
  assert.equal(normalizeGameStats(data, game).periods.home.length, 6);
});

test('missing sections are left out, not errors', () => {
  const data = nfl({ winprobability: undefined, leaders: undefined, scoringPlays: undefined });
  data.boxscore.teams.forEach((t) => { t.statistics = t.statistics.filter((s) => s.name !== 'redZoneAttempts'); }); // college
  const out = normalizeGameStats(data, { ...game, league: 'NCAAF' });
  assert.equal(stat(out, 'Red zone'), undefined);
  assert.equal(out.winProb, null);
  assert.deepEqual([out.leaders, out.scoring], [[], []]);
  assert.deepEqual(normalizeGameStats({ header: data.header }, game).stats, []);
});

test('a long chance-to-win list is thinned but keeps scores and the end', () => {
  const winprobability = Array.from({ length: 1000 }, (_, i) => ({ homeWinPercentage: i / 1000, playId: `p${i}` }));
  const { points, scores } = normalizeGameStats(nfl({ winprobability }), game).winProb;
  assert.ok(points.length <= 124);
  assert.deepEqual(points.at(-1).slice(0, 2), [1, 99.9]);
  assert.equal(scores.length, 2);
  assert.ok(points.some(([x, p]) => x === scores[0][0] && p === scores[0][1]));
});

test('basketball: its own stats, lead changes and no scoring list', () => {
  const data = nfl({ leaders: [{ team: { id: '3' }, leaders: [leader('points', 'M. Dioubate', '15', '5/9 FG')] }] });
  data.boxscore.teams = ['9', '3'].map((id) => box(id, { 'fieldGoalsMade-fieldGoalsAttempted': '24-61', totalTurnovers: '4', leadChanges: '3', largestLead: '8' }));
  const out = normalizeGameStats(data, { ...game, league: 'NCAAB' });
  assert.deepEqual(out.stats.map((s) => s.label), ['Field goals', 'Turnovers', 'Largest lead']);
  assert.equal(out.leadChanges, 3);
  assert.deepEqual(out.scoring, []);
  assert.equal(out.leaders[0].away, null);
});

test('each chance-to-win point carries its clock and score', () => {
  const at = (id, period, clock, awayScore, homeScore) => ({ id, period: { number: period }, clock: { displayValue: clock }, awayScore, homeScore });
  const drives = { previous: [{ plays: [at('p0', 1, '15:00', 0, 0), at('p1', 1, '3:27', 0, 7)] }], current: { plays: [at('p3', 2, '5:00', 7, 7)] } };
  const { points } = normalizeGameStats(nfl({ drives }), game).winProb;
  assert.deepEqual(points[1], [0.25, 75, 1, '3:27', 0, 7]);
  assert.deepEqual(points[2].slice(2), [1, '3:27', 0, 7]); // p2 isn't listed: as p1
  const swapped = normalizeGameStats(nfl({ drives }), { ...game, home_team_abbr: 'GB', away_team_abbr: 'CHI' }).winProb.points;
  assert.deepEqual(swapped[1].slice(4), [7, 0]);
  assert.deepEqual(normalizeGameStats(nfl(), game).winProb.points[0].slice(2), [null, '', null, null]);
});

test('scoring plays are cut down to one line', () => {
  const cases = {
    'Rome Odunze 1 Yd pass from Caleb Williams (Cairo Santos Kick)': 'R. Odunze 1 yd catch',
    "D'Andre Swift 19 Yd Rush (Cairo Santos Kick)": 'D. Swift 19 yd run',
    'Trey Smack 22 Yd Field Goal ': 'T. Smack 22 yd field goal',
    'Savion Williams 14 Yd pass from Jordan Love (Two-Point Pass Conversion Failed)': 'S. Williams 14 yd catch, 2pt failed',
    'Bo Nix 3 Yd Run (DJ Lagway Run for Two-Point Conversion)': 'B. Nix 3 yd run, 2pt good',
    'Caden Knighten 9 Yd Run (Rhett Armstrong PAT blocked)': 'C. Knighten 9 yd run, kick blocked',
    'D.J. Reed 32 Yd Interception Return (Jake Bates Kick)': 'D.J. Reed 32 yd interception return',
    'Dexter Lawrence II Fumble Recovery in End Zone (Evan McPherson Kick)': 'Dexter Lawrence II Fumble Recovery in End Zone',
    'Cam Skattebo 4 Yd Rush (Ben Sauls Kick) (Ben Sauls Kick)': 'C. Skattebo 4 yd run',
    'Team Safety': 'Team Safety',
  };
  for (const [raw, short] of Object.entries(cases)) assert.equal(shortPlayText(raw), short);
});
