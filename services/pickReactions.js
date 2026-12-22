// Emoji reactions on players' picks (your own included), shown in the
// "Everyone's picks" panel. Each player can leave each emoji once per pick
// (tapping it again takes it back).
//
// Reactions hang off the pick itself, so they go when the pick does, and
// triggers in schema.sql clear them if the pick is switched to the other
// side: a 🔥 for one team shouldn't end up on the other.
//
// Who may react is pick-to-see (routes/games.js, routes/props.js): only
// players who can see the picks list.

const db = require('../db/db');
const { httpError } = require('./reports');

// The page has the same list, in the same order: PickReacts in index.html.
const EMOJIS = ['🔥', '😂', '😭', '👀', '💀', '🐐', '🥶', '🤡', '💩', '😢', '🤔', '😱', '😤', '🙏', '💯', '👏', '🤝', '🤮', '🧂'];

// kind -> its tables. `item` is the game's or prop's id column.
const KINDS = {
  game: { picks: 'picks', item: 'game_id', table: 'pick_reactions' },
  prop: { picks: 'prop_picks', item: 'prop_id', table: 'prop_pick_reactions' },
};

// [{ emoji, count, mine, names }] in EMOJIS order, only the ones used.
function summarize(rows, meId) {
  return EMOJIS.map((emoji) => {
    const of = rows.filter((r) => r.emoji === emoji);
    return { emoji, count: of.length, mine: of.some((r) => r.by_id === meId), names: of.map((r) => r.username) };
  }).filter((x) => x.count > 0);
}

// The picks list with each pick's `reactions` added.
function annotate(kind, itemId, picks, meId) {
  const k = KINDS[kind];
  const rows = db
    .prepare(
      `SELECT p.user_id AS pick_user_id, r.emoji, r.user_id AS by_id, u.username
       FROM ${k.table} r JOIN ${k.picks} p ON p.id = r.pick_id JOIN users u ON u.id = r.user_id
       WHERE p.${k.item} = ? ORDER BY r.id`
    )
    .all(itemId);
  return picks.map((p) => ({ ...p, reactions: summarize(rows.filter((r) => r.pick_user_id === p.user_id), meId) }));
}

// Adds the emoji to pickUserId's pick on this game/prop, or takes it back.
// Returns that pick's reactions.
function toggle(kind, itemId, pickUserId, meId, emoji) {
  const k = KINDS[kind];
  if (!EMOJIS.includes(emoji)) throw httpError(400, 'Unknown reaction');
  const pick = db.prepare(`SELECT id, user_id FROM ${k.picks} WHERE ${k.item} = ? AND user_id = ?`).get(itemId, pickUserId);
  if (!pick) throw httpError(404, 'That pick isn’t there anymore');
  const del = db.prepare(`DELETE FROM ${k.table} WHERE pick_id = ? AND user_id = ? AND emoji = ?`).run(pick.id, meId, emoji);
  if (!del.changes) db.prepare(`INSERT INTO ${k.table} (pick_id, user_id, emoji) VALUES (?, ?, ?)`).run(pick.id, meId, emoji);
  return annotate(kind, itemId, [pick], meId)[0].reactions;
}

// The preview on each closed card: Map of game/prop id ->
// { emojis: the most used, up to 3, count: all of them, on_mine: how many
// other players left on my pick }. Pass only the ids whose picks this player
// can see (pick-to-see).
function previews(kind, itemIds, meId) {
  if (!itemIds.length) return new Map();
  const k = KINDS[kind];
  const rows = db
    .prepare(
      `SELECT p.${k.item} AS id, r.emoji, COUNT(*) AS n, SUM(p.user_id = ? AND r.user_id <> ?) AS on_mine
       FROM ${k.table} r JOIN ${k.picks} p ON p.id = r.pick_id
       WHERE p.${k.item} IN (${itemIds.map(() => '?').join(',')})
       GROUP BY p.${k.item}, r.emoji ORDER BY n DESC, MIN(r.id)`
    )
    .all(meId, meId, ...itemIds);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.id)) out.set(r.id, { emojis: [], count: 0, on_mine: 0 });
    const x = out.get(r.id);
    if (x.emojis.length < 3) x.emojis.push(r.emoji);
    x.count += r.n;
    x.on_mine += r.on_mine;
  }
  return out;
}

module.exports = { EMOJIS, annotate, toggle, previews };
