/**
 * Functions to interact with YouTube via `yt-dlp`.
 */

import { spawn } from 'child_process';
import {
  LOCAL_TEMP_DIR,
  MAX_QUEUE_SIZE,
  VIDEO_DURATION_TIMEOUT_MS,
  VIDEO_INFO_MAX_MS,
  VIDEO_INFO_TIMEOUT_MS,
  getYtDlpCommand
} from '../../config/index.js';
import { normalizeYoutubeUrl } from './sanitize.js';
import { UNKNOWN_TITLE } from '../ui/messages.js';

// Every yt-dlp run is a full Python interpreter loading the whole package:
// 60-120 MB of RSS each. These caps exist for memory, not for politeness to
// YouTube. They used to be 3 and 6, chosen when the bot reached YouTube through
// a SOCKS tunnel that throttled the requests long before the process count
// mattered. On a direct connection the caps are reached for real, and six
// interpreters at once put 350-700 MB on top of the audio engine and Node,
// which is most of the service's memory budget.
const DURATION_FETCH_CONCURRENCY = 2;  // Duration lookups started at the same time
const MAX_YTDLP_CONCURRENT = 3;        // Max yt-dlp processes serving users' requests (cross-guild)
// Cap for the runs whose output is accumulated as a string and then parsed
// (a single -J document). Playlist enumeration does not go through this path:
// it is read line by line and never held in full, so a playlist of tens of
// thousands of entries costs only the songs kept from it.
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// A single JSON line describes one video. Anything this long is not one.
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;     // Keep only the tail we would ever log
// A process that ignores the kill signal would leave runYtDlp() pending for
// good, and with it the semaphore slot it holds.
const KILL_ESCALATION_MS = 5000;
// Ceiling on the per-request duration backfill. Each lookup is its own yt-dlp
// run, so a playlist with hundreds of entries missing a duration could keep a
// command waiting far longer than its interaction stays valid.
const MAX_DURATION_LOOKUPS = 60;

const FALLBACK_THUMBNAIL = 'https://i.imgur.com/AfFp7pu.png';

// ─── Global semaphore to limit concurrent yt-dlp processes ──────
// IMPORTANT: a task holding a slot must never wait for another slot, or a full
// semaphore deadlocks. Everything that needs one acquires it through withSlot()
// for the duration of a single yt-dlp process, and never nests two of them.
// The library downloads (libraryCache.js) take no slot: they already run one at
// a time, and must never keep a user's request waiting.
let _activeProcesses = 0;
const _waitQueue = [];

function acquireSlot() {
  if (_activeProcesses < MAX_YTDLP_CONCURRENT) {
    _activeProcesses++;
    return Promise.resolve();
  }
  return new Promise(resolve => _waitQueue.push(resolve));
}

function releaseSlot() {
  if (_waitQueue.length > 0) {
    // Hand the slot straight over instead of releasing and re-counting it
    _waitQueue.shift()();
    return;
  }
  _activeProcesses--;
}

/**
 * Runs `task` while holding one yt-dlp slot.
 * @param {() => Promise<any>} task
 * @returns {Promise<any>}
 */
async function withSlot(task) {
  await acquireSlot();
  try {
    return await task();
  } finally {
    releaseSlot();
  }
}

// yt-dlp processes still running: killed with the bot, which is the only one
// interested in what they are doing.
const _children = new Set();
process.on('exit', () => _children.forEach(child => child.kill('SIGKILL')));

/**
 * Spawns yt-dlp and resolves its stdout once the process exits.
 * Always drains stderr: an unread pipe fills up and blocks the child process.
 * @param {string[]} args - Arguments for yt-dlp
 * @param {number} timeoutMs - Kill the process after this long without output
 * @param {string} label - Log prefix
 * @param {object} [opts]
 * @param {(line: string) => boolean} [opts.onLine] - Called with every complete
 *   stdout line INSTEAD of buffering stdout, so the output is never held whole.
 *   Return false to stop reading and kill the process; `stdout` then resolves empty.
 * @param {number} [opts.maxTotalMs] - Ceiling on the whole run, refreshed output
 *   or not. Without it only the idle timeout applies.
 * @returns {Promise<{stdout: string, stderr: string, code: number|null, timedOut: boolean, tooLarge: boolean}>}
 */
function runYtDlp(args, timeoutMs, label, opts = {}) {
  const { onLine = null, maxTotalMs = 0 } = opts;
  return new Promise((resolve, reject) => {
    const { cmd, args: fullArgs } = getYtDlpCommand(args);
    const child = spawn(cmd, fullArgs);
    _children.add(child);
    // Decoded as text: a multi-byte character split across two chunks would
    // otherwise be mangled, and here every chunk is concatenated to the last.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    let stdout = '';
    let stderr = '';
    let pending = '';   // Tail of the last chunk, up to the next newline
    let reading = onLine !== null;
    let timedOut = false;
    let tooLarge = false;

    // Escalated to SIGKILL if the process is still around: 'close' is the only
    // thing that settles this promise, so a child that survives its kill would
    // hold a semaphore slot for the life of the bot.
    let killEscalation = null;
    const killChild = () => {
      try { child.kill(); } catch { /* already gone */ }
      if (killEscalation) return;
      killEscalation = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, KILL_ESCALATION_MS);
      killEscalation.unref?.();
    };

    const clearTimers = () => {
      clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (killEscalation) clearTimeout(killEscalation);
    };

    const onTimeout = () => {
      timedOut = true;
      killChild();
    };

    // Idle timer: restarted on every chunk, so only a process that has gone
    // quiet is killed. The total timer is what bounds a run that keeps talking.
    let idleTimer = setTimeout(onTimeout, timeoutMs);
    const totalTimer = maxTotalMs > 0 ? setTimeout(onTimeout, maxTotalMs) : null;

    // Feeds `onLine` every complete line and reports whether to keep reading
    const consumeLines = (flush) => {
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line && !onLine(line)) return false;
      }
      if (pending.length > MAX_LINE_BYTES) {
        tooLarge = true;
        return false;
      }
      if (flush && pending.trim()) {
        const line = pending.trim();
        pending = '';
        return onLine(line);
      }
      return true;
    };

    child.stdout.on('data', chunk => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onTimeout, timeoutMs);

      if (onLine) {
        if (!reading) return;   // Already told to stop: the kill is on its way
        pending += chunk;
        if (!consumeLines(false)) {
          reading = false;
          killChild();
        }
        return;
      }

      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_BYTES) {
        tooLarge = true;
        killChild();
      }
    });

    // Consumed and capped: we only ever report the tail on failure
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
    });

    child.on('error', (e) => {
      _children.delete(child);
      clearTimers();
      console.error(`❌ [${label}] Process spawn error: ${e.message}`);
      reject(e);
    });

    child.on('close', (code) => {
      _children.delete(child);
      clearTimers();
      // A process that exits without a trailing newline still has one last line
      if (reading) consumeLines(true);
      resolve({ stdout, stderr, code, timedOut, tooLarge });
    });
  });
}

/**
 * Extracts only the duration of a video (fast fallback function)
 * @param {string} videoUrl - YouTube video URL
 * @returns {Promise<number>} - Duration in seconds (0 if it fails)
 */
async function getVideoDuration(videoUrl) {
  if (typeof videoUrl !== 'string' || !videoUrl.trim()) return 0;
  const url = videoUrl.startsWith('http') ? normalizeYoutubeUrl(videoUrl) : videoUrl;

  return withSlot(async () => {
    let result;
    try {
      result = await runYtDlp([
        '--no-warnings',
        '--no-cache-dir',
        '--skip-download',
        '--force-ipv4',
        '--paths', `home:${LOCAL_TEMP_DIR}`,
        '-J',
        url
      ], VIDEO_DURATION_TIMEOUT_MS, 'DURATION', { maxTotalMs: VIDEO_DURATION_TIMEOUT_MS });
    } catch {
      return 0;
    }

    if (result.timedOut) {
      console.warn(`⏱️ [DURATION] Timeout for ${url.substring(0, 50)}...`);
      return 0;
    }
    if (result.code !== 0 && result.stderr) {
      console.warn(`⚠️ [DURATION] yt-dlp exit code ${result.code}: ${result.stderr.substring(0, 200)}`);
    }

    try {
      return JSON.parse(result.stdout).duration || 0;
    } catch (e) {
      console.warn(`⚠️ [DURATION] Parse error: ${e.message}`);
      return 0;
    }
  });
}

/**
 * Fills in the duration of the songs missing one, a few at a time.
 * Runs OUTSIDE the caller's semaphore slot so the lookups cannot deadlock
 * against the request that produced them.
 *
 * Capped at MAX_DURATION_LOOKUPS: a flat playlist normally comes back with
 * durations already filled in, and when it does not, spawning one yt-dlp run
 * per entry would keep the caller waiting minutes. Songs left without a
 * duration are still queueable — the audio engine has its own ceiling.
 * @param {Array<{url: string, duration: number}>} songs - Mutated in place
 */
async function enrichMissingDurations(songs) {
  const missing = songs.filter(s => !s.duration);
  const pending = missing.slice(0, MAX_DURATION_LOOKUPS);
  if (missing.length > pending.length) {
    console.warn(`⚠️ [DURATION] ${missing.length} songs without duration, looking up only the first ${pending.length}`);
  }
  for (let i = 0; i < pending.length; i += DURATION_FETCH_CONCURRENCY) {
    const batch = pending.slice(i, i + DURATION_FETCH_CONCURRENCY);
    await Promise.all(batch.map(async (song) => {
      const duration = await getVideoDuration(song.url);
      if (duration > 0) song.duration = duration;
    }));
  }
}

/**
 * Maps a yt-dlp entry (playlist/search result) to a queue song.
 * @param {object} entry
 * @returns {{title: string, url: string, thumbnail: string, isLive: boolean, duration: number}}
 */
function toSong(entry) {
  return {
    title: entry.title || UNKNOWN_TITLE,
    url: normalizeYoutubeUrl(entry.webpage_url || entry.url || (entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : '')),
    thumbnail: entry.thumbnails?.[0]?.url || entry.thumbnail || FALLBACK_THUMBNAIL,
    isLive: entry.is_live || false,
    duration: entry.duration || 0
  };
}

/**
 * Gets complete information about a video, playlist or search term.
 *
 * yt-dlp is asked for one JSON document per entry (-j) rather than a single
 * document for the whole playlist (-J), and the lines are turned into songs as
 * they arrive: only the songs are kept, never the output that produced them.
 * Reading stops as soon as MAX_QUEUE_SIZE entries are in hand, since the queue
 * would refuse the rest anyway.
 * @param {string} query - URL or search term
 * @returns {Promise<Array>} - Array of song objects (empty if nothing usable was found)
 * @throws {Error} - 'TIMEOUT' or 'TOO_LARGE' when yt-dlp had to be killed
 */
async function getVideoInfo(query) {
  if (typeof query !== 'string' || !query.trim()) return [];

  // Normalize URL music.youtube.com / m.youtube.com / tracking params → canonical www.youtube.com.
  // This solves cases where yt-dlp with the ANDROID_MUSIC client on a single video returns "null".
  const target = query.startsWith('http') ? normalizeYoutubeUrl(query.trim()) : query.trim();

  const songs = await withSlot(async () => {
    const collected = [];
    let unparsable = 0;

    const result = await runYtDlp([
      '--flat-playlist',
      '-j',
      '--no-warnings',
      '--mark-watched',
      '--no-cache-dir',
      '--no-part',
      '--force-ipv4',
      '--paths', `home:${LOCAL_TEMP_DIR}`,
      '--skip-download',
      // ⚠️ CRITICAL (single video link fix): for a single video yt-dlp performs
      // format selection; with the ANDROID_MUSIC client this often fails
      // ("Requested format is not available") and output becomes null → "No results".
      // Searches/playlists use flat extraction and don't touch formats, so they
      // worked. Here we only need metadata (title, url, duration): the actual
      // download and format choice happen in the Rust engine. By ignoring the
      // format error we still get metadata even for single videos.
      '--ignore-no-formats-error',
      '--compat-options', 'no-youtube-unavailable-videos',
      '--yes-playlist',
      target.startsWith('http') ? target : `ytsearch1:${target}`
    ], VIDEO_INFO_TIMEOUT_MS, 'YT-INFO', {
      maxTotalMs: VIDEO_INFO_MAX_MS,
      onLine: (line) => {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          unparsable++;
          return true;   // One malformed entry must not lose the whole playlist
        }
        if (entry && typeof entry === 'object') {
          const song = toSong(entry);
          if (song.url) collected.push(song);
        }
        return collected.length < MAX_QUEUE_SIZE;
      }
    });

    if (unparsable > 0) {
      console.warn(`[getVideoInfo] ${unparsable} unparsable entr${unparsable === 1 ? 'y' : 'ies'} for "${target.substring(0, 80)}"`);
    }
    // A run killed part-way still has everything it managed to enumerate:
    // dropping thousands of songs already in hand would help nobody.
    if (result.timedOut) {
      if (collected.length === 0) throw new Error('TIMEOUT');
      console.warn(`[getVideoInfo] Timed out after ${collected.length} songs, keeping them`);
    }
    if (result.tooLarge && collected.length === 0) throw new Error('TOO_LARGE');

    if (collected.length === 0) {
      console.warn(`[getVideoInfo] No data from yt-dlp for query: ${target.substring(0, 120)}`);
      if (result.stderr) console.warn(`[getVideoInfo] stderr: ${result.stderr.substring(0, 300)}`);
    } else if (collected.length >= MAX_QUEUE_SIZE) {
      console.warn(`[getVideoInfo] Stopped at the queue ceiling (${MAX_QUEUE_SIZE} songs)`);
    }
    return collected;
  });

  await enrichMissingDurations(songs);
  return songs;
}

// getVideoDuration only backfills durations for getVideoInfo: internal on purpose.
export { getVideoInfo, runYtDlp };
