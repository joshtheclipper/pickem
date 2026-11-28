// Point-spread helpers for spread picks (props with kind = 'spread').
//
// A spread pick stores its line as `home_line`: the home team's number, so
// -3.5 means the home team is favored by 3.5 and +3.5 means the away team
// is. Only half-point lines are allowed, which makes a push impossible.

// The home team's line from ESPN's display text, e.g. "BUF -3.5 · O/U 47.5".
// ESPN names only the favorite, so the abbreviation tells us which side the
// number belongs to. Returns null when there's no usable line.
function homeLineFromOdds(oddsSummary, homeAbbr, awayAbbr) {
  if (!oddsSummary) return null;
  const line = oddsSummary.split(' · ').find((part) => part && !part.startsWith('O/U'));
  if (!line) return null;
  if (/^(EVEN|PK|PICK)/i.test(line)) return 0;
  const m = line.match(/^(\S+)\s+([+-]?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const n = Number(m[2]);
  if (m[1] === homeAbbr) return n;
  if (m[1] === awayAbbr) return -n;
  return null;
}

// True when a spread pick's line differs from ESPN's current line for its
// game (the ALT LINE badge). No ESPN line means nothing to compare against.
function isAltLine(homeLine, game) {
  const espn = homeLineFromOdds(game.odds_summary, game.home_team_abbr, game.away_team_abbr);
  return espn !== null && espn !== homeLine;
}

// A valid line is a half point (x.5) no bigger than 99.5 either way.
function isValidLine(n) {
  return typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 100 && Math.abs(n * 2) % 2 === 1;
}

// 'home' or 'away' covered. With a half-point line the margin can't be 0.
function spreadWinner(homeScore, awayScore, homeLine) {
  return homeScore + homeLine > awayScore ? 'home' : 'away';
}

// Stored as the prop's question so lists, push messages and anywhere else
// that only knows about props still read sensibly: "MIA @ BUF · BUF -3.5".
function spreadQuestion(game, homeLine) {
  const fav = homeLine < 0 ? game.home_team_abbr : game.away_team_abbr;
  return `${game.away_team_abbr} @ ${game.home_team_abbr} · ${fav} -${Math.abs(homeLine)}`;
}

module.exports = { homeLineFromOdds, isAltLine, isValidLine, spreadWinner, spreadQuestion };
