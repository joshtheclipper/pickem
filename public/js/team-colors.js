// Line colors for the chance-to-win chart (index.html): each team's own
// color, as long as it can be seen on the panel behind it and told apart
// from the other team's. Navy and black vanish on the dark theme, gold and
// white on the light one; then it's the team's second color, or a lighter or
// darker shade of either.
(function () {
  const BACKGROUND = { dark: '1a2128', light: 'f1f4f6' }; // --surface2 in style.css
  const FALLBACK = { dark: ['93a1ad', 'eef3f6', 'ff9f2e'], light: ['56626d', '0e1318', 'b85c00'] }; // --dim, --text, --orange
  const MIN_CONTRAST = 2.5;
  const MIN_APART = 90; // distance in RGB

  const rgb = (hex) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const toHex = (c) => c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const luminance = (hex) => {
    const [r, g, b] = rgb(hex).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const apart = (a, b) => Math.hypot(...rgb(a).map((v, i) => v - rgb(b)[i]));
  const hasHue = (hex) => Math.max(...rgb(hex)) - Math.min(...rgb(hex)) >= 40; // not black, white or grey

  // Mixed toward white (dark theme) or black (light) until it shows.
  function shade(hex, theme) {
    const to = theme === 'dark' ? 255 : 0;
    let out = hex;
    for (let mix = 0.1; mix < 1 && contrast(out, BACKGROUND[theme]) < MIN_CONTRAST; mix += 0.1) {
      out = toHex(rgb(hex).map((v) => v + (to - v) * mix));
    }
    return out;
  }

  // A team's usable colors, best first. `team`: { color, alt } as ESPN gives them.
  function choices(team, theme) {
    const { color, alt } = team || {};
    const shows = (hex) => hex && contrast(hex, BACKGROUND[theme]) >= MIN_CONTRAST;
    return [
      shows(color) && color,
      shows(alt) && hasHue(alt) && alt,
      color && hasHue(color) && shade(color, theme),
      alt && hasHue(alt) && shade(alt, theme),
      shows(alt) && alt,
      ...FALLBACK[theme],
    ].filter(Boolean);
  }

  // { away, home } as '#rrggbb'. The home team keeps its best color when the
  // two clash and the away team moves to its next one.
  function chartColors(away, home, theme) {
    const homes = choices(home, theme);
    const aways = choices(away, theme);
    const other = aways.find((c) => apart(c, homes[0]) >= MIN_APART);
    return { away: `#${other}`, home: `#${homes[0]}` };
  }

  const api = { chartColors, contrast, apart, BACKGROUND };
  if (typeof module !== 'undefined') module.exports = api;
  else window.teamColors = api;
}());
