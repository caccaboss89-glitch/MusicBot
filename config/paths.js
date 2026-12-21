/**
 * Centralized bot path configuration
 * All paths are relative to project root
 */

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Project root (one directory above config/)
export const ROOT_DIR = path.join(__dirname, '..');
export const IS_WINDOWS = process.platform === 'win32';
export const PYTHON_BIN = process.env.PYTHON_BIN || (IS_WINDOWS ? 'python' : 'python3');
// Leave yt-dlp's client selection alone: forcing a client list drops the
// formats of most videos (SABR-only / missing-URL streams) and playback fails.
export const DEFAULT_YTDLP_EXTRACTOR_ARGS = 'youtube:player_client=default';
// yt-dlp needs a JavaScript engine to solve YouTube's `n` challenge, and it
// enables only deno on its own. Node is the one interpreter this bot is
// guaranteed to have, so it is the default here. Without it the extraction
// still succeeds, which is what makes the problem easy to miss: it just
// silently returns fewer formats, and with cookies present it fails outright
// with "The page needs to be reloaded".
export const DEFAULT_YTDLP_JS_RUNTIME = 'node';
export const DEFAULT_YTDLP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function isEnvDisabled(value) {
  if (!value || !String(value).trim()) return true;
  const v = String(value).trim().toLowerCase();
  return v === 'none' || v === 'off' || v === 'false' || v === '0' || v === 'no';
}

/**
 * Proxy for yt-dlp. There is NO default: the bot runs on a residential
 * connection and talks to YouTube directly. Set YTDLP_PROXY_URL only if that
 * ever has to change again (VPN, tunnel, another network).
 * @returns {string} Proxy URL, or '' when no proxy must be used
 */
export function resolveYtDlpProxyUrl() {
  const raw = process.env.YTDLP_PROXY_URL;
  if (raw === undefined) return '';
  return isEnvDisabled(raw) ? '' : raw.trim();
}

/**
 * JavaScript engine yt-dlp uses to solve YouTube's `n` challenge.
 * @returns {string|null} Runtime name, or null to let yt-dlp decide on its own
 */
export function resolveYtDlpJsRuntime() {
  if (process.env.YTDLP_JS_RUNTIME !== undefined) {
    const raw = process.env.YTDLP_JS_RUNTIME.trim();
    return isEnvDisabled(raw) ? null : raw;
  }
  return DEFAULT_YTDLP_JS_RUNTIME;
}

export function resolveYtDlpCookieBrowser() {
  if (process.env.YTDLP_COOKIE_BROWSER !== undefined) {
    const raw = process.env.YTDLP_COOKIE_BROWSER.trim();
    return isEnvDisabled(raw) ? null : raw;
  }
  // On Linux servers, Chromium cookies often give only images / no bestaudio
  return IS_WINDOWS ? 'chromium' : null;
}

/**
 * Whether the songs saved in the playlists are downloaded in the background
 * (src/utils/libraryCache.js). On by default only on Linux, where the bot is
 * hosted: a development machine has no use for the whole library.
 * LIBRARY_DOWNLOAD_ENABLED overrides it in both directions.
 * @returns {boolean}
 */
export function isLibraryDownloadEnabled() {
  const raw = process.env.LIBRARY_DOWNLOAD_ENABLED;
  return raw === undefined ? !IS_WINDOWS : !isEnvDisabled(raw);
}

// --- DATA FILE PATHS ---
export const PLAYLIST_FILE = path.join(ROOT_DIR, 'data', 'playlists.json');
export const QUEUE_FILE = path.join(ROOT_DIR, 'data', 'queue_backup.json');
export const STATS_FILE = path.join(ROOT_DIR, 'data', 'stats.json');

// --- BINARY PATHS ---
export const RUST_ENGINE_FILENAME = IS_WINDOWS ? 'discord_audio_mixer.exe' : 'discord_audio_mixer';
export const RUST_ENGINE_PATH = path.join(ROOT_DIR, 'audio_engine', 'target', 'release', RUST_ENGINE_FILENAME);

// --- DIRECTORY PATHS ---
export const LOCAL_TEMP_DIR = path.join(ROOT_DIR, 'temp');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
// Audio files played in place of YouTube videos: the tracks users import
// (src/utils/localTracks.js) and the copies of the songs saved in the playlists
// (src/utils/libraryCache.js). Never versioned. Overridable with LOCAL_MUSIC_DIR
// to keep them out of the project folder.
export const LOCAL_MUSIC_DIR = process.env.LOCAL_MUSIC_DIR && process.env.LOCAL_MUSIC_DIR.trim()
  ? path.resolve(process.env.LOCAL_MUSIC_DIR.trim())
  : path.join(ROOT_DIR, 'music');

// --- YT-DLP UTILITY FUNCTIONS ---
/**
 * Extractor arguments to pass to yt-dlp, overridable via YTDLP_EXTRACTOR_ARGS.
 * @returns {string}
 */
export function resolveYtDlpExtractorArgs() {
  const rawExtractorArgs = process.env.YTDLP_EXTRACTOR_ARGS;
  return (rawExtractorArgs && rawExtractorArgs.trim())
    ? rawExtractorArgs.trim()
    : DEFAULT_YTDLP_EXTRACTOR_ARGS;
}

/**
 * Builds the command line that runs yt-dlp through the Python module, applying
 * the configured proxy, browser cookies, extractor args and user agent.
 * @param {string[]} [additionalArgs=[]] - Arguments appended after the configured ones
 * @returns {{cmd: string, args: string[]}}
 */
export function getYtDlpCommand(additionalArgs = []) {
  const proxyUrl = resolveYtDlpProxyUrl();
  const proxyArgs = proxyUrl ? ['--proxy', proxyUrl] : [];
  const cookieBrowser = resolveYtDlpCookieBrowser();
  const cookiesFromBrowserArgs = cookieBrowser
    ? ['--cookies-from-browser', cookieBrowser]
    : [];
  const extractorArgsValue = resolveYtDlpExtractorArgs();
  const extractorArgs = extractorArgsValue ? ['--extractor-args', extractorArgsValue] : [];
  const userAgentArgs = ['--user-agent', DEFAULT_YTDLP_USER_AGENT];
  const jsRuntime = resolveYtDlpJsRuntime();
  const jsRuntimeArgs = jsRuntime ? ['--js-runtimes', jsRuntime] : [];

  return {
    cmd: PYTHON_BIN,
    args: [
      '-m', 'yt_dlp',
      ...proxyArgs, ...cookiesFromBrowserArgs, ...jsRuntimeArgs,
      ...extractorArgs, ...userAgentArgs, ...additionalArgs
    ]
  };
}
