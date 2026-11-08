#!/usr/bin/env node
/**
 * Script to version stats.json, playlists.json, data/monthly-stats/ and data/covers/ on GitHub.
 * Monthly flow (e.g., July 1): GitHub push (stats+playlists+archive+covers) → local archiving → reset stats.json
 */

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PROJECT_ROOT = path.resolve(__dirname, '..');
const STATS_FILE = path.join(PROJECT_ROOT, 'data', 'stats.json');
const PLAYLIST_FILE = path.join(PROJECT_ROOT, 'data', 'playlists.json');
const MONTHLY_STATS_DIR = path.join(PROJECT_ROOT, 'data', 'monthly-stats');
const COVERS_DIR = path.join(PROJECT_ROOT, 'data', 'covers');
const GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_NAME || 'MusicBot';
const GIT_AUTHOR_EMAIL = process.env.GIT_AUTHOR_EMAIL || 'bot@musicbot.local';
const ROME_TZ = 'Europe/Rome';
const GIT_DATA_FILES = ['data/stats.json', 'data/playlists.json'];
// git status on a grown monthly-stats/ can outrun the 1 MB default
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

const execFileAsync = promisify(execFile);

/**
 * Runs one git command in the project root without blocking the event loop.
 *
 * A synchronous call would stall Node for the whole round trip of a network
 * operation, and while it is stalled nothing drains the audio engine's PCM
 * output: the monthly push was audible as a gap in playback. Arguments are
 * passed as an array, so no shell ever sees them.
 * @param {string[]} args - Git arguments
 * @returns {Promise<string>} stdout
 * @throws {Error} When git exits non-zero; the error carries stdout and stderr
 */
async function git(args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: PROJECT_ROOT,
    encoding: 'utf-8',
    maxBuffer: GIT_MAX_BUFFER
  });
  return stdout;
}

function getRomeCalendarParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: ROME_TZ,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, parseInt(p.value, 10)])
  );
  return { year: parts.year, month: parts.month, day: parts.day };
}

/** Closed month to archive relative to Rome calendar (e.g., July 1 → June). */
function getClosedMonthArchivePaths(now = new Date()) {
  const { year, month } = getRomeCalendarParts(now);
  let archiveYear = year;
  let archiveMonth = month - 1;
  if (archiveMonth < 1) {
    archiveMonth = 12;
    archiveYear -= 1;
  }
  const lastDay = new Date(Date.UTC(archiveYear, archiveMonth, 0)).getUTCDate();
  const yearMonth = `${archiveYear}-${String(archiveMonth).padStart(2, '0')}`;
  const dateStr = `${yearMonth}-${String(lastDay).padStart(2, '0')}`;
  return { yearMonth, dateStr, backupFileName: `stats-${dateStr}.json` };
}

/** Italian label for closed month (e.g., July 1 → "June 2026"). */
function getClosedMonthLabel(now = new Date()) {
  const { yearMonth } = getClosedMonthArchivePaths(now);
  const [year, month] = yearMonth.split('-').map(Number);
  const labelDate = new Date(Date.UTC(year, month - 1, 15, 12, 0, 0));
  return labelDate.toLocaleString('it-IT', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function getGitDataPaths() {
  const paths = [...GIT_DATA_FILES];
  if (fs.existsSync(MONTHLY_STATS_DIR)) {
    paths.push('data/monthly-stats');
  }
  // Covers of the local tracks, which the stats reference (src/utils/localTracks.js)
  if (fs.existsSync(COVERS_DIR)) {
    paths.push('data/covers');
  }
  return paths;
}

function shouldArchiveMonthlyStats(now = new Date()) {
  return getRomeCalendarParts(now).day === 1;
}

async function flushDataToDisk() {
  try {
    const playlistsModule = await import('../src/database/playlists.js');
    playlistsModule.flushDatabaseSync();
    console.log('💾 Playlist flush to disk completed');
  } catch (e) {
    console.warn('⚠️ Playlist flush failed:', e.message);
  }
}

/**
 * Commits and pushes stats.json, playlists.json, monthly-stats/ and covers/ to GitHub.
 * One command at a time: git refuses to run two operations on the same
 * repository at once, and the sequence below depends on its own order anyway.
 * @returns {Promise<boolean>} false only if push fails
 */
async function gitPushDataFiles(commitMsg) {
  const gitPaths = getGitDataPaths();
  await git(['add', '--force', ...gitPaths]);

  const status = await git(['status', '--porcelain', ...gitPaths]);

  if (!status.trim()) {
    console.log('ℹ️ No changes in stats.json / playlists.json / monthly-stats / covers to sync to GitHub');
    return true;
  }

  console.log('📝 Files to be committed:');
  console.log(status);

  await git(['commit', '-m', commitMsg]);
  console.log('✅ Commit created successfully');

  try {
    await git(['push', 'origin', 'HEAD']);
    console.log('✅ stats.json, playlists.json, monthly-stats and covers pushed to GitHub');
  } catch {
    console.warn('⚠️ [STATS-PUSH] Non-fast-forward push; executing git pull --rebase and retrying...');
    try {
      await git(['pull', '--rebase', 'origin', 'main']);
      await git(['push', 'origin', 'HEAD']);
      console.log('✅ Push successful after rebase');
    } catch (e) {
      console.error('❌ [STATS-PUSH] Push failed:', e.message);
      return false;
    }
  }

  return true;
}

/**
 * True when the closed month has already been archived.
 * The rollover is allowed for the whole 1st of the month, so without this check
 * a second run of the day would archive the freshly reset stats.json over the
 * real snapshot and reset the new month's data again.
 */
function isClosedMonthAlreadyArchived(now = new Date()) {
  const { yearMonth, backupFileName } = getClosedMonthArchivePaths(now);
  const backupFilePath = path.join(MONTHLY_STATS_DIR, yearMonth, backupFileName);
  return fs.existsSync(backupFilePath);
}

/** Copies stats.json to monthly-stats/ (local; GitHub push happens before rollover). */
async function archiveMonthlyStats() {
  try {
    const statsContent = fs.readFileSync(STATS_FILE, 'utf-8');
    const statsData = JSON.parse(statsContent);

    try {
      const statsModule = await import('../src/database/stats.js');
      statsModule.computeTopSongs(statsData, 5);
      console.log('🏆 Top songs calculated for local backup');
    } catch (e) {
      console.warn('⚠️ Error calculating top songs:', e.message);
    }

    const { yearMonth, backupFileName } = getClosedMonthArchivePaths();
    const monthDir = path.join(MONTHLY_STATS_DIR, yearMonth);
    if (!fs.existsSync(monthDir)) {
      fs.mkdirSync(monthDir, { recursive: true });
      console.log(`📁 Created directory: ${monthDir}`);
    }

    const backupFilePath = path.join(monthDir, backupFileName);
    fs.writeFileSync(backupFilePath, JSON.stringify(statsData, null, 2), 'utf-8');
    console.log(`📊 Local archive: ${backupFilePath}`);

    return { success: true, backupFilePath };
  } catch (e) {
    console.error('❌ Error archiving monthly stats:', e.message);
    return { success: false, error: e.message };
  }
}

function resetStatsFile() {
  try {
    const emptyStats = {
      users: {},
      global: { songsStarted: 0, songsCompleted: 0, songPlays: {} }
    };
    fs.writeFileSync(STATS_FILE, JSON.stringify(emptyStats, null, 2), 'utf-8');
    console.log('🧹 stats.json reset for new month');
    return true;
  } catch (e) {
    console.error('❌ Error resetting stats file:', e.message);
    return false;
  }
}

async function pushStats(forceArchive = false) {
  try {
    if (!fs.existsSync(STATS_FILE)) {
      console.log('❌ Stats file not found:', STATS_FILE);
      return false;
    }

    if (!fs.existsSync(PLAYLIST_FILE)) {
      console.log('❌ Playlist file not found:', PLAYLIST_FILE);
      return false;
    }

    // The closed month is archived (and stats.json reset) exactly once: any later
    // run of the same day only syncs the new month's data to GitHub.
    const alreadyArchived = isClosedMonthAlreadyArchived();
    const shouldArchive = (forceArchive || shouldArchiveMonthlyStats()) && !alreadyArchived;
    if (alreadyArchived && (forceArchive || shouldArchiveMonthlyStats())) {
      const { yearMonth } = getClosedMonthArchivePaths();
      console.log(`ℹ️ Closed month ${yearMonth} already archived, skipping archiving and reset`);
    }

    try {
      await git(['config', 'user.name', GIT_AUTHOR_NAME]);
      await git(['config', 'user.email', GIT_AUTHOR_EMAIL]);
    } catch (e) {
      console.warn('⚠️ Git config may be already set:', e.message);
    }

    const currentBranch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (currentBranch !== 'main') {
      console.warn(`⚠️ Current branch: ${currentBranch} (not 'main'), will proceed anyway`);
    }

    await flushDataToDisk();

    const monthYear = new Date().toLocaleString('it-IT', { month: 'long', year: 'numeric', timeZone: ROME_TZ });
    const closedMonthLabel = getClosedMonthLabel();
    const commitMsg = shouldArchive
      ? `Monthly data snapshot - ${closedMonthLabel}`
      : `Data update - ${monthYear}`;

    // 1. GitHub push comes BEFORE local archiving/reset — deliberately.
    //
    // On rollover day, stats.json still holds the just-closed month's final
    // numbers (nothing has reset it yet). Pushing now commits that data to
    // GitHub as-is, so the repo's stats.json always reflects "the latest
    // available stats" the moment the new month starts.
    //
    // Archiving and resetting happen locally right after this push, so the
    // freshly written monthly-stats/<month> file is NOT part of this commit.
    // That is intentional too: if it were archived (and reset) first and then
    // pushed, this single commit would contain the same month's data twice —
    // once in stats.json (not yet reset) and once in the new archive file.
    // Instead, the archive file sits on disk uncommitted until the FOLLOWING
    // month's push commits it — by then stats.json holds a different month's
    // data, so the two files never overlap in the same commit.
    console.log('📤 Pushing stats.json, playlists.json, monthly-stats and covers to GitHub...');
    if (!await gitPushDataFiles(commitMsg)) {
      return false;
    }

    // 2. Local archiving + 3. reset (only monthly rollover) — see note above:
    // this order means the file written here reaches GitHub on the NEXT push.
    if (shouldArchive) {
      const closed = getClosedMonthArchivePaths();
      console.log(`📦 Local archiving of closed month (Rome): ${closed.yearMonth}`);
      const archiveResult = await archiveMonthlyStats();
      if (!archiveResult.success) {
        console.error(`❌ Push ok but local archiving failed: ${archiveResult.error}`);
        return false;
      }
      if (!resetStatsFile()) {
        console.error('❌ Archiving ok but stats.json reset failed');
        return false;
      }
    }

    return true;

  } catch (e) {
    console.error('❌ Error pushing stats:', e.message);
    if (e.stderr) console.error('Stderr:', e.stderr.toString());
    if (e.stdout) console.error('Stdout:', e.stdout.toString());
    return false;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const forceArchive = process.argv.includes('--force') || process.argv.includes('--archive');
  if (forceArchive) {
    console.log('📦 Force archive mode enabled (skipped if the closed month is already archived)');
  }
  const success = await pushStats(forceArchive);
  process.exit(success ? 0 : 1);
}

export { pushStats, getRomeCalendarParts, getClosedMonthArchivePaths, getClosedMonthLabel };
