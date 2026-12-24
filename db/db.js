const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// The actual .db file lives in a separate "data" directory from the source
// code (db.js, schema.sql). This matters for Docker: if the data directory
// were the same one schema.sql/db.js live in, mounting a volume there would
// permanently mask any future code updates to those files. Keeping data in
// its own directory means `docker compose up -d --build` always picks up
// code changes, while the volume only ever holds the .db file itself.
const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.DB_PATH || path.join(DEFAULT_DATA_DIR, 'pickem.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const isNew = !fs.existsSync(DB_PATH);

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
db.exec(schema);

if (isNew) {
  console.log(`Created new database at ${DB_PATH}`);
}

// Lightweight migrations for columns added after initial release. Safe to
// run every startup — each one only fires if the column doesn't exist yet,
// so it never touches existing data. CREATE TABLE IF NOT EXISTS (above)
// only helps brand-new tables; altering an *existing* table needs this.
const migrations = [
  { table: 'games', column: 'home_rank', ddl: 'ALTER TABLE games ADD COLUMN home_rank INTEGER' },
  { table: 'games', column: 'away_rank', ddl: 'ALTER TABLE games ADD COLUMN away_rank INTEGER' },
  { table: 'games', column: 'odds_summary', ddl: 'ALTER TABLE games ADD COLUMN odds_summary TEXT' },
  { table: 'games', column: 'status_detail', ddl: 'ALTER TABLE games ADD COLUMN status_detail TEXT' },
  { table: 'games', column: 'home_team_id', ddl: 'ALTER TABLE games ADD COLUMN home_team_id TEXT' },
  { table: 'games', column: 'away_team_id', ddl: 'ALTER TABLE games ADD COLUMN away_team_id TEXT' },
  { table: 'picks', column: 'locked_in', ddl: 'ALTER TABLE picks ADD COLUMN locked_in INTEGER NOT NULL DEFAULT 0' },
  { table: 'picks', column: 'admin_overridden', ddl: 'ALTER TABLE picks ADD COLUMN admin_overridden INTEGER NOT NULL DEFAULT 0' },
  { table: 'prop_picks', column: 'locked_in', ddl: 'ALTER TABLE prop_picks ADD COLUMN locked_in INTEGER NOT NULL DEFAULT 0' },
  { table: 'picks', column: 'admin_edited_at', ddl: 'ALTER TABLE picks ADD COLUMN admin_edited_at TEXT' },
  { table: 'prop_picks', column: 'admin_overridden', ddl: 'ALTER TABLE prop_picks ADD COLUMN admin_overridden INTEGER NOT NULL DEFAULT 0' },
  { table: 'prop_picks', column: 'admin_edited_at', ddl: 'ALTER TABLE prop_picks ADD COLUMN admin_edited_at TEXT' },
  { table: 'users', column: 'notify_slate', ddl: 'ALTER TABLE users ADD COLUMN notify_slate INTEGER NOT NULL DEFAULT 0' },
  { table: 'users', column: 'notify_kickoff', ddl: 'ALTER TABLE users ADD COLUMN notify_kickoff INTEGER NOT NULL DEFAULT 0' },
  { table: 'games', column: 'points', ddl: 'ALTER TABLE games ADD COLUMN points INTEGER NOT NULL DEFAULT 1' },
  { table: 'props', column: 'points', ddl: 'ALTER TABLE props ADD COLUMN points INTEGER NOT NULL DEFAULT 1' },
  { table: 'games', column: 'possession', ddl: 'ALTER TABLE games ADD COLUMN possession TEXT' },
  { table: 'games', column: 'down_distance', ddl: 'ALTER TABLE games ADD COLUMN down_distance TEXT' },
  { table: 'games', column: 'down_distance_short', ddl: 'ALTER TABLE games ADD COLUMN down_distance_short TEXT' },
  { table: 'games', column: 'red_zone', ddl: 'ALTER TABLE games ADD COLUMN red_zone INTEGER NOT NULL DEFAULT 0' },
  { table: 'games', column: 'last_play', ddl: 'ALTER TABLE games ADD COLUMN last_play TEXT' },
  { table: 'users', column: 'whats_new_seen', ddl: 'ALTER TABLE users ADD COLUMN whats_new_seen TEXT' },
  { table: 'users', column: 'whats_new_auto', ddl: 'ALTER TABLE users ADD COLUMN whats_new_auto INTEGER NOT NULL DEFAULT 1' },
  { table: 'users', column: 'hidden_leagues', ddl: "ALTER TABLE users ADD COLUMN hidden_leagues TEXT NOT NULL DEFAULT ''" },
  { table: 'users', column: 'default_league', ddl: "ALTER TABLE users ADD COLUMN default_league TEXT NOT NULL DEFAULT 'smart' CHECK (default_league IN ('smart','NFL','NCAAF','NCAAB'))" },
  { table: 'users', column: 'scroll_to_live', ddl: 'ALTER TABLE users ADD COLUMN scroll_to_live INTEGER NOT NULL DEFAULT 1' },
  { table: 'users', column: 'notify_report', ddl: 'ALTER TABLE users ADD COLUMN notify_report INTEGER NOT NULL DEFAULT 1' },
  { table: 'users', column: 'report_seen', ddl: 'ALTER TABLE users ADD COLUMN report_seen INTEGER' },
  { table: 'users', column: 'theme', ddl: "ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark','light','system'))" },
];
for (const m of migrations) {
  const cols = db.prepare(`PRAGMA table_info(${m.table})`).all();
  if (!cols.some((c) => c.name === m.column)) {
    db.exec(m.ddl);
    console.log(`Migrated: added ${m.table}.${m.column}`);
  }
}

// Rebuild a table whose CHECK constraints are older than schema.sql's.
// SQLite can't alter a CHECK, so a table whose stored definition lacks
// `marker` is rebuilt from schema.sql: create the new table, copy every row
// (ids included, so picks keep pointing at the right game/prop), drop the
// old one, rename. Columns that only exist in the new definition get their
// defaults. Foreign keys are switched off for the swap — otherwise dropping
// the old table would cascade-delete every pick on it.
function rebuildIfMissing(table, marker, why) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!row || row.sql.includes(marker)) return;

  const def = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
  if (!def) throw new Error(`schema.sql has no definition for ${table}`);
  const tmp = `${table}_rebuild`;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).join(', ');

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(def[0].replace(`CREATE TABLE IF NOT EXISTS ${table}`, `CREATE TABLE ${tmp}`));
      db.exec(`INSERT INTO ${tmp} (${cols}) SELECT ${cols} FROM ${table}`);
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
      const broken = db.pragma('foreign_key_check');
      if (broken.length) throw new Error(`foreign key check failed after rebuilding ${table}`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  console.log(`Migrated: rebuilt ${table} to ${why}`);
}
rebuildIfMissing('games', "'NCAAB'", 'allow NCAAB');
// Spread picks: props gains kind/game_id/home_line/alt_line and a wider
// correct_answer CHECK; prop_picks.answer also accepts home/away.
rebuildIfMissing('props', "'spread'", 'allow spread picks');
rebuildIfMissing('prop_picks', "'home','away'", 'allow spread picks');
db.exec(schema); // recreate the indexes dropped along with the old tables

module.exports = db;
