/**
 * Local copies of the songs saved in the playlists, so they start at once
 * instead of waiting for yt-dlp.
 *
 * A song keeps its own url everywhere (playlists, queue, statistics): only the
 * audio engine is given the copy in its place, at the moment it loads the song
 * (libraryPlaybackUrl). Copies are named after the song they hold, so one saved
 * in several playlists is downloaded once. Whether a copy exists is always read
 * from the disk: deleting one is safe at any time, the song streams meanwhile
 * and is downloaded again.
 *
 * Downloads run one at a time and far apart: they go through the same address
 * and the same YouTube account as live playback, so a block earned here would
 * stop the music as well.
 */

import { createHash } from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { LOCAL_MUSIC_DIR, isLibraryDownloadEnabled } from '../../config/index.js';
import { loadDatabase, migrateUserData } from '../database/playlists.js';
import { songRejectionReason } from '../queue/QueueManager.js';
import { probeFormat } from './localTracks.js';
import { LOCAL_TRACK_PREFIX, isLocalTrackUrl, normalizeYoutubeUrl, safeJSONParse, sanitizeTitle } from './sanitize.js';
import { runYtDlp } from './youtube.js';

// Hidden, so listLocalFolders() never offers it for import
const LIBRARY_FOLDER = '.library';
const LIBRARY_DIR = path.join(LOCAL_MUSIC_DIR, LIBRARY_FOLDER);
const LIBRARY_URL_PREFIX = `${LOCAL_TRACK_PREFIX}${LIBRARY_FOLDER}/`;
// Inside LIBRARY_DIR so that a finished download only has to be renamed
const WORK_DIR = path.join(LIBRARY_DIR, 'work');
const FAILURES_FILE = path.join(LIBRARY_DIR, 'failures.json');

const HOUR_MS = 60 * 60 * 1000;
const START_DELAY_MS = 60 * 1000;
// Random gap between two downloads
const MIN_GAP_MS = 30 * 1000;
const MAX_GAP_MS = 60 * 1000;
const IDLE_CHECK_MS = 5 * 60 * 1000;      // How often new songs are looked for once every song has its copy
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_MISSING_SECONDS = 10;           // Tolerated difference from the duration saved with the song
const MAX_RETRY_DAYS = 30;                // A song that keeps failing is retried after 1, 2, 4... days, up to this
const FAILURES_BEFORE_PAUSE = 3;
const FIRST_PAUSE_MS = HOUR_MS;           // YouTube lifts its rate limit within the hour
const LONGEST_PAUSE_MS = 6 * HOUR_MS;
const MAX_REASON_CHARS = 200;

// What yt-dlp reports when YouTube is refusing this address or account rather
// than one video. "Sign in" alone is not enough: it also opens the messages of
// private and age-restricted videos.
const YOUTUBE_BLOCK = /not a bot|rate-limited|try again later|captcha|likely being blocked|needs to be reloaded|HTTP Error 429/i;

// Songs that could not be downloaded, by copy name: { title, reason, attempts, retryAt }
let failures = {};
let newFailures = 0;   // Songs failed for the first time since the last success or pause
let pauseMs = 0;       // Length of the last pause, 0 after a success
let downloadingName = null; // Copy name of the song being downloaded now

/**
 * Name of a song's copy in LIBRARY_DIR: the video id for YouTube, a hash of the
 * url for anything else.
 * @param {string} url - Song url
 * @returns {string}
 */
function copyName(url) {
  const video = /^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})(?:&|$)/.exec(normalizeYoutubeUrl(url));
  return video ? video[1] : createHash('sha1').update(url).digest('hex').slice(0, 16);
}

/**
 * What the audio engine has to load to play a song.
 * @param {string} url - Song url
 * @returns {string} The song's copy when there is one, `url` itself otherwise
 */
function libraryPlaybackUrl(url) {
  if (isLocalTrackUrl(url)) return url;
  const name = copyName(url);
  return fsSync.existsSync(path.join(LIBRARY_DIR, name)) ? LIBRARY_URL_PREFIX + name : url;
}

/**
 * Where a song's audio stands, for the dashboard.
 * @param {string} url - Song url
 * @returns {'saved'|'downloading'|'streaming'} 'saved' when it plays from a file on this machine
 */
function librarySongState(url) {
  if (libraryPlaybackUrl(url) !== url || isLocalTrackUrl(url)) return 'saved';
  return copyName(url) === downloadingName ? 'downloading' : 'streaming';
}

/**
 * Deletes a copy the audio engine could not play, so its song streams from the
 * next load on.
 * @param {string|undefined} source - What the engine was given (libraryPlaybackUrl)
 * @returns {boolean} false when it was not a copy, or the copy is still there
 */
function discardLibraryCopy(source) {
  if (!source?.startsWith(LIBRARY_URL_PREFIX)) return false;
  try {
    fsSync.rmSync(path.join(LIBRARY_DIR, source.slice(LIBRARY_URL_PREFIX.length)), { force: true });
    return true;
  } catch (e) {
    console.error(`❌ [LIBRARY] Unplayable copy not deleted: ${e.message}`);
    return false;
  }
}

/**
 * Saved songs that have no copy yet and are not waiting for a retry.
 * @returns {Promise<Map<string, object>>} Song by copy name, the server's playlist first
 */
async function findMissingSongs() {
  await fs.mkdir(LIBRARY_DIR, { recursive: true });
  const copies = new Set(await fs.readdir(LIBRARY_DIR));
  const { server = [], users = {} } = loadDatabase();
  const personal = Object.values(users).flatMap(data => Object.values(migrateUserData(data).playlists));
  const missing = new Map();
  for (const song of [server, ...personal].flat()) {
    if (!/^https?:\/\//i.test(song?.url) || songRejectionReason(song)) continue;
    const name = copyName(song.url);
    if (copies.has(name) || failures[name]?.retryAt > Date.now()) continue;
    if (!missing.has(name)) missing.set(name, song);
  }
  return missing;
}

/**
 * Downloads a song and puts it in place as its copy. The audio is kept as it
 * comes, without re-encoding it.
 * @param {string} name - Copy name
 * @param {object} song
 * @throws {Error} Whose message says why there is no copy
 */
async function downloadCopy(name, song) {
  // Emptied first: a run cut short leaves its partial files here
  await fs.rm(WORK_DIR, { recursive: true, force: true });
  await fs.mkdir(WORK_DIR, { recursive: true });

  const { stderr, code, timedOut } = await runYtDlp([
    '-f', 'bestaudio',
    '--no-playlist',
    '--force-ipv4',
    '--impersonate', 'chrome',
    '--abort-on-unavailable-fragments',
    '--no-cache-dir',
    '--no-warnings',
    '--quiet',
    '--paths', `home:${WORK_DIR}`,
    '-o', 'audio.%(ext)s',
    normalizeYoutubeUrl(song.url)
  ], DOWNLOAD_TIMEOUT_MS, 'LIBRARY');
  if (timedOut) throw new Error(`still downloading after ${DOWNLOAD_TIMEOUT_MS / 60000} minutes`);
  if (code !== 0) {
    const lines = stderr.trim().split('\n');
    throw new Error(lines.findLast(line => line.startsWith('ERROR:')) || lines.at(-1) || `yt-dlp exit code ${code}`);
  }

  const [fileName] = await fs.readdir(WORK_DIR);
  if (!fileName) throw new Error('yt-dlp left no file');
  const filePath = path.join(WORK_DIR, fileName);
  const format = await probeFormat(filePath);
  if (!format?.duration) throw new Error('the file is not readable audio');
  if (song.duration - format.duration > MAX_MISSING_SECONDS) {
    throw new Error(`the audio lasts ${Math.round(format.duration)}s instead of ${song.duration}s`);
  }

  // Written out before it gets its final name: a power cut right after the
  // rename would otherwise leave a truncated copy that passes for a whole one.
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(filePath, path.join(LIBRARY_DIR, name));
}

/** Writes `failures` to disk, so a restart does not retry every failed song. */
async function saveFailures() {
  try {
    await fs.writeFile(`${FAILURES_FILE}.tmp`, JSON.stringify(failures, null, 2));
    await fs.rename(`${FAILURES_FILE}.tmp`, FAILURES_FILE);
  } catch (e) {
    console.error(`❌ [LIBRARY] Failures not saved: ${e.message}`);
  }
}

/**
 * Downloads the first missing song.
 * @returns {Promise<number>} How long to wait before the next call, in ms
 */
async function downloadNextSong() {
  const missing = await findMissingSongs();
  if (missing.size === 0) return IDLE_CHECK_MS;

  const [name, song] = missing.entries().next().value;
  const title = sanitizeTitle(song.title);
  const gapMs = MIN_GAP_MS + Math.random() * (MAX_GAP_MS - MIN_GAP_MS);
  try {
    downloadingName = name;
    await downloadCopy(name, song);
    console.log(`📚 [LIBRARY] Saved "${title}", ${missing.size - 1} left`);
    newFailures = 0;
    pauseMs = 0;
    if (failures[name]) {
      delete failures[name];
      await saveFailures();
    }
    return gapMs;
  } catch (e) {
    const reason = e.message.slice(0, MAX_REASON_CHARS);
    const attempts = (failures[name]?.attempts || 0) + 1;
    const retryDays = Math.min(2 ** (attempts - 1), MAX_RETRY_DAYS);
    failures[name] = { title, reason, attempts, retryAt: Date.now() + retryDays * 24 * HOUR_MS };
    await saveFailures();
    console.warn(`⚠️ [LIBRARY] "${title}" not saved, next attempt in ${retryDays}d: ${reason}`);

    // One song failing says nothing about the others, several in a row do.
    // Songs already known to fail are left out of the count.
    if (attempts === 1) newFailures++;
    if (!YOUTUBE_BLOCK.test(e.message) && newFailures < FAILURES_BEFORE_PAUSE) return gapMs;

    newFailures = 0;
    pauseMs = Math.min(pauseMs * 2 || FIRST_PAUSE_MS, LONGEST_PAUSE_MS);
    console.warn(`⏸️ [LIBRARY] Downloads paused for ${pauseMs / HOUR_MS}h`);
    return pauseMs;
  } finally {
    downloadingName = null;
  }
}

/**
 * Keeps the copies up to date with the playlists, for as long as the bot runs.
 */
async function startLibraryDownloads() {
  if (!isLibraryDownloadEnabled()) return;
  failures = safeJSONParse(FAILURES_FILE, {});
  let waitMs = START_DELAY_MS;
  for (;;) {
    await new Promise(r => setTimeout(r, waitMs));
    waitMs = await downloadNextSong();
  }
}

export { libraryPlaybackUrl, librarySongState, discardLibraryCopy, startLibraryDownloads };
