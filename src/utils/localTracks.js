/**
 * Audio files on the bot's own machine, played in place of YouTube videos.
 *
 * They live under LOCAL_MUSIC_DIR, one subfolder per album or collection, and
 * become songs like any other: the url is LOCAL_TRACK_PREFIX followed by the
 * file's path inside LOCAL_MUSIC_DIR, and the audio engine decodes the file with
 * ffmpeg directly instead of streaming it through yt-dlp. Files placed straight
 * in LOCAL_MUSIC_DIR, outside any subfolder, are never offered for import.
 */

import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { FALLBACK_THUMBNAIL, LOCAL_MUSIC_DIR } from '../../config/index.js';
import { LOCAL_TRACK_PREFIX, isLocalTrackUrl } from './sanitize.js';

// Only these are handed to ffprobe: whatever else sits in a folder (covers,
// lyrics, videos) is ignored rather than probed.
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus', '.wma', '.aif', '.aiff'
]);
const FFPROBE_TIMEOUT_MS = 15000;
// The tags include the embedded lyrics: a few KB per track
const FFPROBE_MAX_BUFFER = 1024 * 1024;
const PROBE_CONCURRENCY = 4;

/**
 * @param {string} name - File name
 * @returns {boolean}
 */
function isAudioFile(name) {
  return AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/**
 * @param {string} relative - Path relative to LOCAL_MUSIC_DIR, platform separators
 * @returns {string} The same path with '/' separators, as stored in song urls
 */
function toPosix(relative) {
  return relative.split(path.sep).join('/');
}

/**
 * Absolute path of something inside LOCAL_MUSIC_DIR. Anything that would
 * resolve outside it (absolute paths, `..`) is refused rather than opened.
 * @param {string} relative - '/'-separated path inside LOCAL_MUSIC_DIR
 * @returns {string|null}
 */
function resolveInsideMusicDir(relative) {
  const absolute = path.resolve(LOCAL_MUSIC_DIR, relative);
  const back = path.relative(LOCAL_MUSIC_DIR, absolute);
  if (!back || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) return null;
  return absolute;
}

/**
 * Runs ffprobe on a file and returns duration and tags. Tag names come back
 * lower-cased: MP4 and ID3 spell them in lower case, Vorbis comments in upper.
 * @param {string} filePath - Absolute path
 * @returns {Promise<{duration: number, tags: Object<string, string>}|null>} null if ffprobe could not read it
 */
function probeFormat(filePath) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration:format_tags', '-of', 'json', filePath],
      { timeout: FFPROBE_TIMEOUT_MS, maxBuffer: FFPROBE_MAX_BUFFER, windowsHide: true },
      (error, stdout) => {
        if (error) {
          console.warn(`⚠️ [LOCAL] ffprobe failed on ${filePath}: ${error.message}`);
          return resolve(null);
        }
        try {
          const format = JSON.parse(stdout).format || {};
          const tags = {};
          for (const [key, value] of Object.entries(format.tags || {})) tags[key.toLowerCase()] = String(value);
          resolve({ duration: parseFloat(format.duration) || 0, tags });
        } catch (e) {
          console.warn(`⚠️ [LOCAL] Unreadable ffprobe output for ${filePath}: ${e.message}`);
          resolve(null);
        }
      }
    );
  });
}

/**
 * Maps `items` through `fn` with at most `limit` calls in flight, keeping order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Position of a track in its album, from a tag like "11" or "11/14".
 * @param {Object<string, string>} tags
 * @returns {number} Infinity when the file carries no track number
 */
function trackNumber(tags) {
  const parsed = parseInt(tags.track, 10);
  return Number.isNaN(parsed) ? Infinity : parsed;
}

/**
 * Builds the queue song for a local file. The title follows the "Artist - Title"
 * shape of YouTube titles, which is what the lyrics lookup splits on.
 * @param {string} relative - '/'-separated path inside LOCAL_MUSIC_DIR
 * @param {{duration: number, tags: Object<string, string>}} format
 * @returns {{title: string, url: string, thumbnail: string, isLive: boolean, duration: number}}
 */
function toLocalSong(relative, format) {
  const artist = (format.tags.artist || '').trim();
  const name = (format.tags.title || '').trim()
    || path.posix.basename(relative, path.posix.extname(relative));
  return {
    title: artist ? `${artist} - ${name}` : name,
    url: LOCAL_TRACK_PREFIX + relative,
    thumbnail: FALLBACK_THUMBNAIL,
    isLive: false,
    duration: Math.round(format.duration)
  };
}

/**
 * Every folder under LOCAL_MUSIC_DIR that directly holds at least one audio
 * file, as '/'-separated paths relative to it. Hidden folders are skipped.
 * @returns {Promise<string[]>} Sorted; empty when LOCAL_MUSIC_DIR does not exist
 */
async function listLocalFolders() {
  const folders = [];

  const walk = async (relative) => {
    let entries;
    try {
      entries = await fs.readdir(path.join(LOCAL_MUSIC_DIR, relative), { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`⚠️ [LOCAL] Cannot read ${path.join(LOCAL_MUSIC_DIR, relative)}: ${e.message}`);
      return;
    }
    if (relative && entries.some(entry => entry.isFile() && isAudioFile(entry.name))) {
      folders.push(toPosix(relative));
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) await walk(path.join(relative, entry.name));
    }
  };

  await walk('');
  return folders.sort((a, b) => a.localeCompare(b));
}

/**
 * Reads the audio files of one folder (not of its subfolders) as queue songs,
 * in album order when the files carry track numbers, by file name otherwise.
 * @param {string} folder - One of the paths listLocalFolders() returns
 * @returns {Promise<{songs: Array<object>, unreadable: number}|null>} null when
 *   the folder does not exist; `unreadable` counts the files ffprobe rejected
 */
async function scanLocalFolder(folder) {
  const absoluteDir = resolveInsideMusicDir(folder);
  if (!absoluteDir) return null;

  let entries;
  try {
    entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const files = entries.filter(entry => entry.isFile() && isAudioFile(entry.name)).map(entry => entry.name);
  const probed = await mapWithConcurrency(files, PROBE_CONCURRENCY, async (name) => {
    const format = await probeFormat(path.join(absoluteDir, name));
    return format && format.duration > 0 ? { name, format } : null;
  });

  const readable = probed.filter(Boolean);
  readable.sort((a, b) =>
    (trackNumber(a.format.tags) - trackNumber(b.format.tags)) || a.name.localeCompare(b.name));

  return {
    songs: readable.map(({ name, format }) => toLocalSong(`${folder}/${name}`, format)),
    unreadable: files.length - readable.length
  };
}

/**
 * Lyrics embedded in a local track's tags.
 * @param {string} url - Song url
 * @returns {Promise<string|null>} null for anything that is not a local track
 *   carrying lyrics
 */
async function readLocalLyrics(url) {
  if (!isLocalTrackUrl(url)) return null;
  const filePath = resolveInsideMusicDir(url.slice(LOCAL_TRACK_PREFIX.length));
  if (!filePath) return null;

  const format = await probeFormat(filePath);
  if (!format) return null;
  // MP4 names the tag 'lyrics', ID3 'lyrics-<language>', Vorbis 'unsyncedlyrics'
  const key = Object.keys(format.tags)
    .find(k => k === 'lyrics' || k.startsWith('lyrics-') || k === 'unsyncedlyrics');
  return key ? format.tags[key].trim() || null : null;
}

export { listLocalFolders, scanLocalFolder, readLocalLyrics };
