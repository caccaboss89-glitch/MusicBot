/**
 * Audio files on the bot's own machine, played in place of YouTube videos.
 *
 * They live under LOCAL_MUSIC_DIR, one subfolder per album or collection, and
 * become songs like any other: the url is LOCAL_TRACK_PREFIX followed by the
 * file's path inside LOCAL_MUSIC_DIR, and the audio engine decodes the file with
 * ffmpeg directly instead of streaming it through yt-dlp. Files placed straight
 * in LOCAL_MUSIC_DIR, outside any subfolder, are never offered for import.
 *
 * Each track's cover (the artwork embedded in the file, or else a picture in
 * its folder) is kept as a small JPEG in COVERS_DIR, ready to be uploaded with
 * the messages that show it and published with the stats for the stats site.
 */

import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { DATA_DIR, LOCAL_MUSIC_DIR, LOCAL_TEMP_DIR } from '../../config/index.js';
import { LOCAL_TRACK_PREFIX, isLocalTrackUrl } from './sanitize.js';

// Only these are handed to ffprobe: whatever else sits in a folder (covers,
// lyrics, videos) is ignored rather than probed.
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus', '.wma', '.aif', '.aiff'
]);
// Pictures used as the cover of the tracks in their folder that embed none
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const FFPROBE_TIMEOUT_MS = 15000;
const FFMPEG_TIMEOUT_MS = 30000;
// The tags include the embedded lyrics: a few KB per track
const FFPROBE_MAX_BUFFER = 1024 * 1024;
const PROBE_CONCURRENCY = 4;
const COVER_CONCURRENCY = 2;

// Under DATA_DIR because scripts/push-stats.js versions it with the stats: the
// stats site has no other way to reach a local track's cover (see
// localCoverStatsPath()).
const COVERS_DIR_NAME = 'covers';
const COVERS_DIR = path.join(DATA_DIR, COVERS_DIR_NAME);
// Longest side of a stored cover. Discord shows embed thumbnails at 80 px, so
// this is plenty, and keeps each file within a few tens of KB.
const COVER_SIZE_PX = 320;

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
 * shape of YouTube titles, which is what the lyrics lookup splits on. There is
 * no thumbnail url: what embeds show is the cover kept in COVERS_DIR.
 * @param {string} relative - '/'-separated path inside LOCAL_MUSIC_DIR
 * @param {{duration: number, tags: Object<string, string>}} format
 * @returns {{title: string, url: string, thumbnail: null, isLive: boolean, duration: number}}
 */
function toLocalSong(relative, format) {
  const artist = (format.tags.artist || '').trim();
  const name = (format.tags.title || '').trim()
    || path.posix.basename(relative, path.posix.extname(relative));
  return {
    title: artist ? `${artist} - ${name}` : name,
    url: LOCAL_TRACK_PREFIX + relative,
    thumbnail: null,
    isLive: false,
    duration: Math.round(format.duration)
  };
}

// ─── Covers ─────────────────────────────────────────────────

/**
 * Name of a track's cover in COVERS_DIR, derived from its path so that two
 * tracks never share one and the name is safe as an attachment name.
 * @param {string} relative - '/'-separated path inside LOCAL_MUSIC_DIR
 * @returns {string}
 */
function coverFileName(relative) {
  return `cover-${createHash('sha1').update(relative).digest('hex').slice(0, 16)}.jpg`;
}

/**
 * Writes the first picture found in `input` to `output`, scaled down to
 * COVER_SIZE_PX. For an audio file that picture is its embedded artwork.
 * @param {string} input - Audio file or image, absolute path
 * @param {string} output - JPEG path
 * @returns {Promise<boolean>} false when `input` holds no picture ffmpeg can read
 */
function renderCover(input, output) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      [
        '-v', 'error', '-y', '-i', input,
        '-map', '0:v:0', '-frames:v', '1',
        '-vf', `scale=${COVER_SIZE_PX}:${COVER_SIZE_PX}:force_original_aspect_ratio=decrease`,
        '-q:v', '4', output
      ],
      { timeout: FFMPEG_TIMEOUT_MS, windowsHide: true },
      (error) => resolve(!error)
    );
  });
}

/**
 * First picture of a folder, by name.
 * @param {string} dir - Absolute path
 * @returns {Promise<string|null>}
 */
async function firstFolderImage(dir) {
  try {
    const names = (await fs.readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b));
    return names.length > 0 ? path.join(dir, names[0]) : null;
  } catch {
    return null;
  }
}

/**
 * Makes sure a track's cover is in COVERS_DIR: the artwork embedded in the
 * file, or else the first picture in its folder. Nothing is redone while the
 * stored cover is newer than the track; a track left with no picture at all
 * loses whatever cover an earlier version of the file had.
 * @param {string} relative - '/'-separated path inside LOCAL_MUSIC_DIR
 */
async function ensureCover(relative) {
  const trackPath = resolveInsideMusicDir(relative);
  if (!trackPath) return;
  const coverPath = path.join(COVERS_DIR, coverFileName(relative));

  let trackStat;
  try {
    trackStat = await fs.stat(trackPath);
  } catch {
    return;   // The file is gone: nothing to show a cover for
  }
  const coverStat = await fs.stat(coverPath).catch(() => null);
  if (coverStat && coverStat.mtimeMs >= trackStat.mtimeMs) return;

  try {
    await fs.mkdir(COVERS_DIR, { recursive: true });
    await fs.mkdir(LOCAL_TEMP_DIR, { recursive: true });
    // Rendered aside and renamed, so a message never uploads a half-written
    // file. Aside means LOCAL_TEMP_DIR: a render cut short by a crash is swept
    // from there, instead of lingering in COVERS_DIR and being published.
    const tmpPath = path.join(LOCAL_TEMP_DIR, coverFileName(relative));
    let rendered = await renderCover(trackPath, tmpPath);
    if (!rendered) {
      const folderImage = await firstFolderImage(path.dirname(trackPath));
      rendered = !!folderImage && await renderCover(folderImage, tmpPath);
    }
    if (rendered) {
      await fs.rename(tmpPath, coverPath);
    } else {
      await fs.rm(tmpPath, { force: true });
      await fs.rm(coverPath, { force: true });
    }
  } catch (e) {
    console.warn(`⚠️ [LOCAL] Cover of ${relative} not saved: ${e.message}`);
  }
}

/**
 * Name of a local track's cover, to show it in an embed as
 * "attachment://<name>" with the file uploaded alongside (localCoverPath).
 * @param {string} url - Song url
 * @returns {string|null} null for anything that is not a local track with a cover
 */
function localCoverName(url) {
  if (!isLocalTrackUrl(url)) return null;
  const name = coverFileName(url.slice(LOCAL_TRACK_PREFIX.length));
  return fsSync.existsSync(path.join(COVERS_DIR, name)) ? name : null;
}

/**
 * @param {string} name - A name returned by localCoverName()
 * @returns {string} Absolute path of that cover
 */
function localCoverPath(name) {
  return path.join(COVERS_DIR, path.basename(name));
}

/**
 * Thumbnail the stats record for a local track: its cover's path relative to
 * DATA_DIR, which the stats site resolves against the published data folder.
 * @param {string} url - Song url
 * @returns {string|null} null for anything that is not a local track with a cover
 */
function localCoverStatsPath(url) {
  const name = localCoverName(url);
  return name ? `${COVERS_DIR_NAME}/${name}` : null;
}

// ─── Folders ────────────────────────────────────────────────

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
 * Names of the audio files directly inside a folder.
 * @param {string} folder - '/'-separated path inside LOCAL_MUSIC_DIR
 * @returns {Promise<string[]|null>} null when the folder does not exist
 */
async function listAudioFiles(folder) {
  const absoluteDir = resolveInsideMusicDir(folder);
  if (!absoluteDir) return null;
  try {
    const entries = await fs.readdir(absoluteDir, { withFileTypes: true });
    return entries.filter(entry => entry.isFile() && isAudioFile(entry.name)).map(entry => entry.name);
  } catch {
    return null;
  }
}

/**
 * Reads the audio files of one folder (not of its subfolders) as queue songs,
 * in album order when the files carry track numbers, by file name otherwise.
 * Their covers are brought up to date on the way.
 * @param {string} folder - One of the paths listLocalFolders() returns
 * @returns {Promise<{songs: Array<object>, unreadable: number}|null>} null when
 *   the folder does not exist; `unreadable` counts the files ffprobe rejected
 */
async function scanLocalFolder(folder) {
  const files = await listAudioFiles(folder);
  if (!files) return null;

  const probed = await mapWithConcurrency(files, PROBE_CONCURRENCY, async (name) => {
    const format = await probeFormat(path.join(LOCAL_MUSIC_DIR, folder, name));
    return format && format.duration > 0 ? { relative: `${folder}/${name}`, name, format } : null;
  });

  const readable = probed.filter(Boolean);
  readable.sort((a, b) =>
    (trackNumber(a.format.tags) - trackNumber(b.format.tags)) || a.name.localeCompare(b.name));
  await mapWithConcurrency(readable, COVER_CONCURRENCY, ({ relative }) => ensureCover(relative));

  return {
    songs: readable.map(({ relative, format }) => toLocalSong(relative, format)),
    unreadable: files.length - readable.length
  };
}

/**
 * Brings the cover of every local track up to date. Run at startup, so the
 * covers exist for tracks however they reached the playlists.
 */
async function ensureLocalCovers() {
  const tracks = [];
  for (const folder of await listLocalFolders()) {
    for (const name of (await listAudioFiles(folder)) || []) tracks.push(`${folder}/${name}`);
  }
  await mapWithConcurrency(tracks, COVER_CONCURRENCY, ensureCover);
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

export {
  probeFormat,
  listLocalFolders,
  scanLocalFolder,
  ensureLocalCovers,
  localCoverName,
  localCoverPath,
  localCoverStatsPath,
  readLocalLyrics
};
