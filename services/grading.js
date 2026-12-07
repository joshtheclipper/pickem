const db = require('../db/db');
const { fetchScoreboard, alignToSavedSides } = require('./espn');
const { spreadWinner, isAltLine } = require('./spread');

/**
 * Grades every open spread pick whose game is final: closes the prop with
 * the side that covered and scores each answer. A prop the admin has
 * already graded (status 'closed') is left alone, so a manual "Change to"
 * sticks. Returns how many props were graded.
 */
function gradeSpreadProps() {
  const ready = db
    .prepare(
      `SELECT pr.id, pr.home_line, g.home_score, g.away_score
       FROM props pr JOIN games g ON g.id = pr.game_id
       WHERE pr.kind = 'spread' AND pr.status = 'open' AND pr.home_line IS NOT NULL
         AND g.status = 'final' AND g.home_score IS NOT NULL AND g.away_score IS NOT NULL`
    )
    .all();
  const closeProp = db.prepare("UPDATE props SET status = 'closed', correct_answer = ? WHERE id = ?");
  const scorePicks = db.prepare(
    "UPDATE prop_picks SET is_correct = (answer = ?), updated_at = datetime('now') WHERE prop_id = ?"
  );
  db.transaction(() => {
    for (const pr of ready) {
      const covered = spreadWinner(pr.home_score, pr.away_score, pr.home_line);
      closeProp.run(covered, pr.id);
      scorePicks.run(covered, pr.id);
    }
  })();
  return ready.length;
}

// Spread picks lock at kickoff. ESPN sometimes moves a start time after the
// pick is posted, so keep each open spread pick's lock time on its game's.
function syncSpreadLockTimes() {
  db.prepare(
    `UPDATE props SET locks_at = (SELECT start_time FROM games WHERE games.id = props.game_id)
     WHERE kind = 'spread' AND status = 'open'
       AND locks_at IS NOT (SELECT start_time FROM games WHERE games.id = props.game_id)`
  ).run();
}

// ESPN's line moves during the week, so re-check each spread pick's ALT LINE
// flag against the current one until kickoff. After that the flag freezes on
// the last line ESPN posted (the sync keeps it once ESPN drops the odds).
function syncSpreadAltLines() {
  const open = db
    .prepare(
      `SELECT pr.id, pr.home_line, pr.alt_line, g.odds_summary, g.home_team_abbr, g.away_team_abbr
       FROM props pr JOIN games g ON g.id = pr.game_id
       WHERE pr.kind = 'spread' AND pr.status = 'open' AND pr.home_line IS NOT NULL AND g.status = 'scheduled'`
    )
    .all();
  const setAlt = db.prepare('UPDATE props SET alt_line = ? WHERE id = ?');
  db.transaction(() => {
    for (const pr of open) {
      const alt = isAltLine(pr.home_line, pr) ? 1 : 0;
      if (alt !== pr.alt_line) setAlt.run(alt, pr.id);
    }
  })();
}

// A game that's on now: ESPN says it's in progress, or it's past kickoff
// and the sync hasn't seen it start yet.
const LIVE_SQL = "(status = 'in_progress' OR (status = 'scheduled' AND start_time <= ?))";

// True when a football game (NFL/NCAAF) is on right now. The server syncs
// those every 30 seconds so down & distance stays close to live.
function footballIsLive() {
  return !!db
    .prepare(`SELECT 1 FROM games WHERE league IN ('NFL','NCAAF') AND ${LIVE_SQL} LIMIT 1`)
    .get(new Date().toISOString());
}

/**
 * Re-fetches scores for all non-final games currently in the DB and grades
 * any picks attached to games that just went final. Safe to call repeatedly
 * (e.g. from a cron job or a manual "Sync Now" button).
 *
 * liveFootballOnly: only refetch the NFL/NCAAF weeks that have a game on
 * right now — the cheap 30-second pass between the full 2-minute syncs.
 */
async function syncAndGrade({ liveFootballOnly = false } = {}) {
  const pendingGames = liveFootballOnly
    ? db
        .prepare(
          `SELECT DISTINCT league, season_year, week FROM games
           WHERE league IN ('NFL','NCAAF') AND ${LIVE_SQL}`
        )
        .all(new Date().toISOString())
    : db.prepare("SELECT DISTINCT league, season_year, week FROM games WHERE status != 'final'").all();

  let updatedGames = 0;
  let gradedPicks = 0;

  for (const { league, season_year, week } of pendingGames) {
    let events;
    try {
      events = await fetchScoreboard(league, week, season_year);
    } catch (err) {
      console.error(`Failed to sync ${league} week ${week}:`, err.message);
      continue;
    }

    const updateStmt = db.prepare(`
      UPDATE games SET home_score = ?, away_score = ?, status = ?, status_detail = ?, winner = ?,
        possession = ?, down_distance = ?, down_distance_short = ?, red_zone = ?, last_play = ?,
        home_rank = ?, away_rank = ?,
        -- ESPN drops the line once a game tips off; keep the last one we saw.
        odds_summary = COALESCE(?, odds_summary),
        home_team_id = COALESCE(?, home_team_id), away_team_id = COALESCE(?, away_team_id)
      WHERE espn_event_id = ? AND league = ? AND season_year = ?
    `);

    const savedSides = db.prepare(
      'SELECT home_team_abbr, away_team_abbr FROM games WHERE espn_event_id = ? AND league = ? AND season_year = ?'
    );

    for (const espnEv of events) {
      const ev = alignToSavedSides(espnEv, savedSides.get(espnEv.espn_event_id, league, season_year));
      const result = updateStmt.run(
        ev.home_score,
        ev.away_score,
        ev.status,
        ev.status_detail,
        ev.winner,
        ev.possession,
        ev.down_distance,
        ev.down_distance_short,
        ev.red_zone,
        ev.last_play,
        ev.home_rank,
        ev.away_rank,
        ev.odds_summary,
        ev.home_team_id,
        ev.away_team_id,
        ev.espn_event_id,
        league,
        season_year
      );
      if (result.changes > 0) updatedGames += result.changes;
    }
  }

  // Grade any picks tied to games that are final but not yet graded.
  const finalGames = db
    .prepare("SELECT id, winner FROM games WHERE status = 'final' AND winner IS NOT NULL")
    .all();

  const gradeStmt = db.prepare(
    "UPDATE picks SET is_correct = ?, updated_at = datetime('now') WHERE game_id = ? AND is_correct IS NULL"
  );

  const tx = db.transaction((games) => {
    for (const g of games) {
      if (g.winner === 'tie') {
        // Ties count as no one correct (pushes). Mark as 0 either way.
        const r = gradeStmt.run(0, g.id);
        gradedPicks += r.changes;
        continue;
      }
      const correctPicks = db.prepare('SELECT id, pick FROM picks WHERE game_id = ? AND is_correct IS NULL').all(g.id);
      for (const p of correctPicks) {
        const isCorrect = p.pick === g.winner ? 1 : 0;
        db.prepare("UPDATE picks SET is_correct = ?, updated_at = datetime('now') WHERE id = ?").run(isCorrect, p.id);
        gradedPicks += 1;
      }
    }
  });
  tx(finalGames);

  syncSpreadLockTimes();
  syncSpreadAltLines();
  const gradedSpreads = gradeSpreadProps();

  return { updatedGames, gradedPicks, gradedSpreads, checkedGroups: pendingGames.length };
}

module.exports = { syncAndGrade, gradeSpreadProps, footballIsLive };
