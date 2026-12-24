-- Pick'em Challenge schema

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  pin_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  -- Opt-in: send this player a Web Push notification when the admin posts a
  -- new slate (games or the first prop) for a league/week. Off by default;
  -- toggled from the Account page, which also registers the push
  -- subscription rows below.
  notify_slate INTEGER NOT NULL DEFAULT 0,
  -- Opt-in: push a reminder ~1 hour before a game kicks off (or a prop
  -- locks) if this player still hasn't picked it. Separate from
  -- notify_slate; both share the push_subscriptions rows below.
  notify_kickoff INTEGER NOT NULL DEFAULT 0,
  -- UI color mode chosen on the Account page: 'dark' | 'light' | 'system'.
  -- Stored on the account so it follows the player to every device.
  theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark','light','system')),
  -- "What's new" pop-up: the release the player ticked "Hide this next
  -- time" on (public/js/whats-new.js names each release), and whether it
  -- should pop up after updates at all (Account page switch).
  whats_new_seen TEXT,
  whats_new_auto INTEGER NOT NULL DEFAULT 1,
  -- Account page "League Visibility": leagues this player hid from the
  -- league tabs on their Picks screen, comma-separated (e.g. 'NCAAF,NCAAB').
  -- Display only: it changes nothing else (Board, notifications, the
  -- "Waiting on" lists all still cover every league).
  hidden_leagues TEXT NOT NULL DEFAULT '',
  -- Account page "Default league": which tab the Picks page opens on.
  -- 'smart' (whichever league is live, else next to kick off) or a league.
  default_league TEXT NOT NULL DEFAULT 'smart' CHECK (default_league IN ('smart','NFL','NCAAF','NCAAB')),
  -- Account page "Scroll to live games": whether the Picks page scrolls
  -- down to the live (or last finished) game when a league or week opens.
  scroll_to_live INTEGER NOT NULL DEFAULT 1,
  -- Opt-out: push when the commissioner publishes a weekly report. On by
  -- default, so everyone with a subscribed device gets them; the Account
  -- page has a switch.
  notify_report INTEGER NOT NULL DEFAULT 1,
  -- The weekly report this player last closed in the pop-up. The newest
  -- published report pops up once if it isn't this one.
  report_seen INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per browser/device a player has granted notification permission
-- on. A player can have several (phone + laptop). Rows are pruned lazily:
-- when a push send comes back 404/410 the endpoint is dead and we delete it.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);

-- Profile photos. The browser crops/shrinks the image to a small square
-- JPEG before upload (see public/account.html), so rows stay tiny; the
-- server still caps the upload size in routes/avatars.js. updated_at (ms)
-- doubles as the cache-busting version in avatar URLs.
CREATE TABLE IF NOT EXISTS user_avatars (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Dedup guard so re-saving a slate (or adding a second prop) doesn't fire a
-- second round of notifications for the same league/week/kind.
CREATE TABLE IF NOT EXISTS slate_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league TEXT NOT NULL,
  season_year INTEGER NOT NULL,
  week INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('games','props')),
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(league, season_year, week, kind)
);

-- Dedup guard for kickoff reminders: one row per player per game/prop
-- they've already been reminded about, so the job never repeats itself.
CREATE TABLE IF NOT EXISTS kickoff_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('game','prop')),
  item_id INTEGER NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, kind, item_id)
);

CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  espn_event_id TEXT NOT NULL,
  league TEXT NOT NULL CHECK (league IN ('NFL','NCAAF','NCAAB')),
  season_year INTEGER NOT NULL,
  week INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  home_team TEXT NOT NULL,
  home_team_abbr TEXT NOT NULL,
  home_team_logo TEXT,
  away_team TEXT NOT NULL,
  away_team_abbr TEXT NOT NULL,
  away_team_logo TEXT,
  home_score INTEGER,
  away_score INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | in_progress | final
  status_detail TEXT, -- live quarter/clock text from ESPN, e.g. "8:23 - 3rd Quarter"; only meaningful while in_progress
  -- Live football situation from ESPN, set only while a play is on (NULL
  -- at halftime, between quarters, and once the game ends; never set for
  -- basketball): which side has the ball, "3rd & 7 at NO 45" and its
  -- short form "3rd & 7", and whether it's a red-zone drive.
  possession TEXT, -- 'home' | 'away' | NULL
  down_distance TEXT,
  down_distance_short TEXT,
  red_zone INTEGER NOT NULL DEFAULT 0,
  -- Live football with no down & distance (after a score, kickoffs,
  -- timeouts, between quarters): ESPN's last play, e.g. "MIN Field Goal
  -- Good", shown in its place. NULL otherwise.
  last_play TEXT,
  winner TEXT, -- 'home' | 'away' | 'tie' | NULL
  home_rank INTEGER, -- AP Top 25 rank (1-25), NULL if unranked
  away_rank INTEGER,
  odds_summary TEXT, -- e.g. "BUF -3.5, O/U 47.5" for display only, not used in grading
  -- ESPN team ids, used to pull each team's season schedule for the
  -- "View matchup" panel. NULL on rows saved before these existed; the
  -- score sync (and the matchup route itself) fills them in.
  home_team_id TEXT,
  away_team_id TEXT,
  included INTEGER NOT NULL DEFAULT 1, -- admin-selected for the challenge
  -- What a correct pick on this game is worth (whole number, 1+). Set by the
  -- admin on the Games tab. Standings are summed from this at query time, so
  -- changing it after grading re-scores everyone immediately.
  points INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(espn_event_id)
);

CREATE TABLE IF NOT EXISTS picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  pick TEXT NOT NULL CHECK (pick IN ('home','away')),
  is_correct INTEGER, -- NULL until graded, then 0 or 1
  -- Player-initiated "lock in" — separate from the game's own kickoff lock.
  -- A pick becomes visible to other players (pick-to-see) once either this
  -- is set, or the game itself has started. See routes/games.js.
  locked_in INTEGER NOT NULL DEFAULT 0,
  -- Set when an admin uses the "Manage picks" override to set/change this
  -- pick on the player's behalf. Cleared again if the player changes the
  -- pick themselves afterward (only possible if it's still unlocked and
  -- the game hasn't started) — at that point it's genuinely their own
  -- choice again. See routes/picks.js and routes/admin.js.
  admin_overridden INTEGER NOT NULL DEFAULT 0,
  -- When that override happened (UTC, datetime('now') format). Kept apart
  -- from updated_at, which grading and lock-in also bump. NULL on overrides
  -- made before this column existed; the UI shows "time not recorded".
  admin_edited_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, game_id)
);

CREATE INDEX IF NOT EXISTS idx_games_week ON games(league, season_year, week);
CREATE INDEX IF NOT EXISTS idx_picks_user ON picks(user_id);
CREATE INDEX IF NOT EXISTS idx_picks_game ON picks(game_id);

-- Free-text yes/no prop questions the admin writes in, e.g.
-- "Will there be a 50+ yard field goal this week?" — and spread picks
-- (kind = 'spread'): pick a side against a fixed line on one game. Spread
-- picks lock at the game's kickoff (locks_at is kept in step with the
-- game's start_time by the score sync) and grade themselves from the final
-- score — see services/grading.js.
CREATE TABLE IF NOT EXISTS props (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league TEXT NOT NULL CHECK (league IN ('NFL','NCAAF','NCAAB')),
  season_year INTEGER NOT NULL,
  week INTEGER NOT NULL,
  question TEXT NOT NULL,
  locks_at TEXT, -- optional; NULL means it stays open until the admin grades it
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  correct_answer TEXT CHECK (correct_answer IN ('yes','no','home','away')), -- set when graded; home/away for spreads
  included INTEGER NOT NULL DEFAULT 1,
  points INTEGER NOT NULL DEFAULT 1, -- same as games.points
  kind TEXT NOT NULL DEFAULT 'prop' CHECK (kind IN ('prop','spread')),
  -- Spread picks only: the game, and the home team's line (-3.5 = home
  -- favored by 3.5). Always a half point, so there's no push. Fixed when the
  -- pick is created; later ESPN line moves don't change it.
  game_id INTEGER REFERENCES games(id),
  home_line REAL,
  -- 1 while the line differs from ESPN's current line for the game. The
  -- score sync re-checks it as ESPN's line moves, up to kickoff. Players see
  -- an ALT LINE badge.
  alt_line INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS prop_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prop_id INTEGER NOT NULL REFERENCES props(id) ON DELETE CASCADE,
  answer TEXT NOT NULL CHECK (answer IN ('yes','no','home','away')), -- home/away on spread picks
  is_correct INTEGER, -- NULL until graded
  -- Player-initiated "lock in", same pick-to-see mechanic as picks.locked_in
  -- (see routes/games.js) — a player can't view everyone else's answer on a
  -- prop until they've committed their own, or the prop itself has locked.
  locked_in INTEGER NOT NULL DEFAULT 0,
  -- Same admin override flag + timestamp as picks.admin_overridden /
  -- picks.admin_edited_at, set from the Manage picks tab.
  admin_overridden INTEGER NOT NULL DEFAULT 0,
  admin_edited_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, prop_id)
);

CREATE INDEX IF NOT EXISTS idx_props_week ON props(league, season_year, week);
CREATE INDEX IF NOT EXISTS idx_prop_picks_user ON prop_picks(user_id);
CREATE INDEX IF NOT EXISTS idx_prop_picks_prop ON prop_picks(prop_id);

-- Auto-slate: builds each league's weekly slate from ESPN on a schedule.
-- One settings row per league; `config` is JSON (see services/autoSlate.js
-- for its fields and defaults). last_build_slot remembers which scheduled
-- build time already ran, so a restart doesn't build the same week twice.
CREATE TABLE IF NOT EXISTS auto_slate_settings (
  league TEXT PRIMARY KEY CHECK (league IN ('NFL','NCAAF','NCAAB')),
  config TEXT NOT NULL,
  last_build_slot TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Each week the auto-slate builds. status:
--   draft     - "Wait for me": fills the Slate screen for an admin to post
--   approved  - "Post automatically": posts at post_at
--   posted    - in the real slate (games / props)
--   discarded - an admin dismissed it
--   skipped   - nothing built or posted (the week already had a slate, no games fit, ...); `note` says why
--   failed    - building or posting hit an error; `note` has it
-- `plan` is JSON: { games: [{ event, straight, spread }], props: [{ question, points }] }.
CREATE TABLE IF NOT EXISTS auto_slate_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league TEXT NOT NULL CHECK (league IN ('NFL','NCAAF','NCAAB')),
  season_year INTEGER NOT NULL,
  week INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','approved','posted','discarded','skipped','failed')),
  post_at TEXT,
  plan TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  posted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auto_slate_runs_week ON auto_slate_runs(league, season_year, week);

-- Weekly reports the commissioner writes (services/reports.js). status:
--   draft     - being written, players can't see it
--   scheduled - publishes itself at publish_at (ISO UTC)
--   published - players see it; published_at is when (datetime('now') form)
-- period_start / period_end (ms) are the calendar week (Tue-Tue, as on the
-- Leaderboard's "By week") its island picks and highlights cover;
-- period_week is that week's number, Overall-style. `blocks` is JSON, the
-- report's sections in order: [{ id, type, hidden, data }]; see
-- services/reports.js for each type. notified is claimed (0 -> 1) by the
-- one publish that sends the push, so a report never pushes twice.
CREATE TABLE IF NOT EXISTS weekly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','published')),
  title TEXT NOT NULL DEFAULT 'Weekly Report',
  subtitle TEXT NOT NULL DEFAULT '',
  period_start INTEGER,
  period_end INTEGER,
  period_week INTEGER,
  blocks TEXT NOT NULL DEFAULT '[]',
  publish_at TEXT,
  published_at TEXT,
  edited_at TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_weekly_reports_status ON weekly_reports(status, published_at);

-- Photos and GIFs in weekly reports. The commissioner's browser shrinks
-- photos before upload; GIFs go up as they are (capped in routes/reports.js).
-- width/height let the page hold the right space before the image loads.
CREATE TABLE IF NOT EXISTS report_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Emoji reactions on a published report: each player can leave each emoji
-- once (tapping it again takes it back).
CREATE TABLE IF NOT EXISTS report_reactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id INTEGER NOT NULL REFERENCES weekly_reports(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(report_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS idx_report_reactions_report ON report_reactions(report_id);

-- Emoji reactions on a player's pick (services/pickReactions.js): each
-- player can leave each emoji once per pick. Switching a pick to the other
-- side clears its reactions.
CREATE TABLE IF NOT EXISTS pick_reactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(pick_id, user_id, emoji)
);
CREATE TABLE IF NOT EXISTS prop_pick_reactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pick_id INTEGER NOT NULL REFERENCES prop_picks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(pick_id, user_id, emoji)
);
CREATE TRIGGER IF NOT EXISTS trg_pick_switched AFTER UPDATE OF pick ON picks
WHEN OLD.pick <> NEW.pick
BEGIN DELETE FROM pick_reactions WHERE pick_id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS trg_prop_pick_switched AFTER UPDATE OF answer ON prop_picks
WHEN OLD.answer <> NEW.answer
BEGIN DELETE FROM prop_pick_reactions WHERE pick_id = NEW.id; END;
