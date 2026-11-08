/**
 * Statistics system for the music bot
 * Tracks:
 * - Listening time per user (only when bot plays, not paused)
 * - "Add to playlist" interactions per user (server and personal)
 * - Global counters: songs started and completed
 *
 * A song is counted as listened when the audio engine confirms it is really
 * producing audio (see recordSongStart), never when it merely finishes: that
 * way crossfades, skips and gapless transitions all count, while tracks that
 * fail to stream never do.
 */

import fs from 'fs';
import path from 'path';
import { STATS_FILE } from '../../config/paths.js';
import { canonicalSongKey, isLocalTrackUrl } from '../utils/sanitize.js';
import { localCoverStatsPath } from '../utils/localTracks.js';

// NOTE ON CACHING: unlike playlists.js, this module deliberately re-reads
// stats.json on every mutation instead of holding the document in memory.
// The monthly rollover (scripts/push-stats.js) archives and TRUNCATES the file
// underneath a running bot; an in-memory copy would write the closed month
// straight back over the fresh one. Writes happen a few times per song, so the
// cost is irrelevant compared to that risk.

// ─── In-memory map of active timers ──────────────────────
// guildId → Map<userId, startTimestamp>
const activeListeners = new Map();

// Static buffer for pending time (not yet written to disk)
const pendingTime = {};

// Periodic write of the time already accumulated by users who stopped
// listening. Time still being accrued by an active listener is only added to
// the buffer when their timer stops, so a non-graceful crash still loses the
// session in progress; the timers themselves are stopped on pause, disconnect,
// queue end and shutdown, which covers every ordinary case.
setInterval(() => {
  try { flushPendingAndSave(); } catch { /* periodic flush: retried on the next tick */ }
}, 60 * 1000); // Every 60 seconds

// ─── Loading / Saving ──────────────────────────────

function getDefaultStats() {
  return {
    users: {},
    global: {
      songsStarted: 0,
      songsCompleted: 0,
      songPlays: {}
    },
    lastUpdated: null
  };
}

function loadStats() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      const raw = fs.readFileSync(STATS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      // Ensure base structure
      if (!data.users) data.users = {};
      if (!data.global) data.global = { songsStarted: 0, songsCompleted: 0 };
      if (!data.global.songsStarted) data.global.songsStarted = 0;
      if (!data.global.songsCompleted) data.global.songsCompleted = 0;
      if (!data.global.songPlays) data.global.songPlays = {};
      return data;
    }
  } catch (e) {
    // Never fall back to empty stats on top of a readable-but-broken file:
    // the next save would wipe a whole month of data. Quarantine it instead,
    // so the content stays recoverable by hand.
    console.error('⚠️ [STATS] Error loading stats:', e.message);
    try {
      const quarantineFile = `${STATS_FILE}.corrupt-${Date.now()}`;
      fs.renameSync(STATS_FILE, quarantineFile);
      console.error(`🚑 [STATS] Unreadable stats file moved to ${quarantineFile}`);
    } catch (e2) {
      console.error('❌ [STATS] Unable to quarantine the corrupt stats file:', e2.message);
    }
  }
  return getDefaultStats();
}

function saveStats(data) {
  try {
    const dir = path.dirname(STATS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    data.lastUpdated = new Date().toISOString();
    // Atomic write: write to temp file, then rename (prevents corruption on crash)
    const tmpFile = STATS_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpFile, STATS_FILE);
  } catch (e) {
    console.error('❌ [STATS] Error saving stats:', e.message);
  }
}

function ensureUser(data, userId, discordUser = null) {
  if (!data.users[userId]) {
    data.users[userId] = {
      listeningTimeMs: 0,
      serverPlaylistAdds: 0,
      personalPlaylistAdds: 0
    };
  }
  // Migration: ensure all fields
  const u = data.users[userId];
  if (typeof u.listeningTimeMs !== 'number') u.listeningTimeMs = 0;
  if (typeof u.serverPlaylistAdds !== 'number') u.serverPlaylistAdds = 0;
  if (typeof u.personalPlaylistAdds !== 'number') u.personalPlaylistAdds = 0;
  if (!u.songPlays) u.songPlays = {};

  // Add Discord info if provided
  if (discordUser) {
    u.username = discordUser.username;
    u.global_name = discordUser.globalName || null;
    u.avatar = discordUser.avatar;
    u.discriminator = discordUser.discriminator;
  }
  return u;
}

// ─── Listening timers ───────────────────────────────────────

/**
 * Start tracking listening time for a user in a guild.
 * If the user is already tracked, does nothing (avoids double counting).
 */
function startListening(guildId, userId) {
  if (!guildId || !userId) return;
  let guildMap = activeListeners.get(guildId);
  if (!guildMap) {
    guildMap = new Map();
    activeListeners.set(guildId, guildMap);
  }
  // If already tracked, ignore
  if (guildMap.has(userId)) return;
  guildMap.set(userId, Date.now());
}

/**
 * Stop tracking for a single user and accumulate time in in-memory stats.
 * Returns accumulated ms (or 0 if not tracked).
 * Does NOT save to disk — saving happens separately.
 */
function stopListening(guildId, userId) {
  if (!guildId || !userId) return 0;
  const guildMap = activeListeners.get(guildId);
  if (!guildMap || !guildMap.has(userId)) return 0;

  const startTime = guildMap.get(userId);
  guildMap.delete(userId);
  if (guildMap.size === 0) activeListeners.delete(guildId);

  const elapsed = Math.max(0, Date.now() - startTime);

  // Accumulate in stats file (load, update, save immediately NO — we do it in batch)
  // We use an intermediate buffer to avoid I/O for each single stop
  // Actual flush to disk happens in flushGuildAndSave or flushAllGuildsAndSave
  if (!pendingTime[userId]) pendingTime[userId] = 0;
  pendingTime[userId] += elapsed;

  return elapsed;
}


const MAX_LISTENER_AGE_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Close listeners left active for more than 24h (stale from crash/bug).
 * They are stopped rather than dropped, so the time they did accumulate is
 * still credited instead of being thrown away.
 */
function cleanupStaleListeners() {
  const now = Date.now();
  for (const [guildId, guildMap] of [...activeListeners]) {
    for (const [userId, startTime] of [...guildMap]) {
      if (now - startTime > MAX_LISTENER_AGE_MS) {
        stopListening(guildId, userId);
      }
    }
  }
}

/**
 * Start tracking for all humans in the bot's voice channel.
 * Should be called when bot starts playing or resumes from pause.
 */
function startAllListeners(guildId, voiceChannel) {
  if (!guildId || !voiceChannel || !voiceChannel.members) return;
  try {
    voiceChannel.members.forEach(member => {
      if (!member.user.bot) {
        startListening(guildId, member.user.id);
      }
    });
  } catch (e) {
    console.warn('⚠️ [STATS] Error in startAllListeners:', e.message);
  }
}

/**
 * Stop tracking for all active users in a guild.
 * Does NOT save to disk — only accumulates times in pending buffer.
 */
function stopAllListeners(guildId) {
  if (!guildId) return;
  const guildMap = activeListeners.get(guildId);
  if (!guildMap || guildMap.size === 0) return;

  // Copy keys before iterating (avoids modifications during iteration)
  const userIds = [...guildMap.keys()];
  for (const userId of userIds) {
    stopListening(guildId, userId);
  }
}

/**
 * Write all accumulated pending times to disk + save stats file.
 * Should be called on bot disconnect from channel or shutdown.
 */
function flushPendingAndSave() {
  try {
    // Clean stale listeners (active for >24h are definitely orphaned)
    cleanupStaleListeners();

    const pending = pendingTime;
    if (!pending || Object.keys(pending).length === 0) return;

    const data = loadStats();
    for (const [userId, ms] of Object.entries(pending)) {
      if (ms > 0) {
        ensureUser(data, userId);
        data.users[userId].listeningTimeMs += ms;
      }
    }
    saveStats(data);

    // Reset buffer
    for (const key of Object.keys(pendingTime)) {
      delete pendingTime[key];
    }
  } catch (e) {
    console.error('❌ [STATS] Error in flushPendingAndSave:', e.message);
  }
}

/**
 * Stop all active timers for a specific guild, then flush to disk.
 * Used when bot disconnects from a voice channel.
 */
function flushGuildAndSave(guildId) {
  stopAllListeners(guildId);
  flushPendingAndSave();
}

/**
 * Stop ALL active timers on ALL guilds, then flush to disk.
 * Used on program shutdown (SIGINT, uncaughtException).
 */
function flushAllGuildsAndSave() {
  try {
    const guildIds = [...activeListeners.keys()];
    for (const guildId of guildIds) {
      stopAllListeners(guildId);
    }
    flushPendingAndSave();
    console.log(`📊 [STATS] Complete flush of all guilds (${guildIds.length} active)`);
  } catch (e) {
    console.error('❌ [STATS] Error in flushAllGuildsAndSave:', e.message);
  }
}

// ─── Song playback tracking ────────────────────────

/**
 * Record a confirmed playback start: the song is really producing audio.
 * Single entry point for "a song was listened to": bumps the global counter,
 * the play count (global and for every listener in the voice channel) and
 * (re)starts the listening timers, all within one write to disk.
 * @param {string} guildId
 * @param {{ url: string, title: string, thumbnail?: string }} songInfo
 * @param {object|null} voiceChannel - Discord voice channel (with .members)
 */
function recordSongStart(guildId, songInfo, voiceChannel = null) {
  try {
    if (!songInfo || !songInfo.url) return;
    const url = canonicalSongKey(songInfo.url);
    const entry = {
      title: songInfo.title || 'Unknown',
      url,
      // A local track has no thumbnail on the web: its cover is published with the stats
      thumbnail: isLocalTrackUrl(url) ? localCoverStatsPath(url) : (songInfo.thumbnail || null)
    };

    const data = loadStats();
    data.global.songsStarted = (data.global.songsStarted || 0) + 1;

    // ── Global ──
    if (!data.global.songPlays[url]) {
      data.global.songPlays[url] = { ...entry, count: 0 };
    }
    data.global.songPlays[url].count++;
    data.global.songPlays[url].title = entry.title;
    if (entry.thumbnail) data.global.songPlays[url].thumbnail = entry.thumbnail;

    // ── Per user: all in voice channel ──
    if (voiceChannel && voiceChannel.members) {
      voiceChannel.members.forEach(member => {
        if (member.user.bot) return;
        const userId = member.user.id;
        ensureUser(data, userId, member.user);
        if (!data.users[userId].songPlays[url]) {
          data.users[userId].songPlays[url] = { ...entry, count: 0 };
        }
        data.users[userId].songPlays[url].count++;
        data.users[userId].songPlays[url].title = entry.title;
        if (entry.thumbnail) data.users[userId].songPlays[url].thumbnail = entry.thumbnail;
      });
    }

    saveStats(data);

    // Listening timers: also picks up users who joined the channel mid-session
    startAllListeners(guildId, voiceChannel);
  } catch (e) {
    console.error('⚠️ [STATS] Error in recordSongStart:', e.message);
  }
}

/**
 * Calculate top N songs globally and per user, adding
 * `topSongs` fields to data object. Should be called before monthly archiving.
 * @param {object} data - Stats data (mutated in-place)
 * @param {number} limit - Number of top songs to keep (default: 5)
 * @returns {object} data with added topSongs
 */
function computeTopSongs(data, limit = 5) {
  const sortByCounts = plays =>
    Object.values(plays || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map(({ title, url, thumbnail, count }) => ({ title, url, thumbnail, count }));

  data.global.topSongs = sortByCounts(data.global.songPlays);

  for (const userData of Object.values(data.users || {})) {
    userData.topSongs = sortByCounts(userData.songPlays);
  }

  return data;
}

// ─── Global song counters ──────────────────────────────

function incrementSongsCompleted() {
  try {
    const data = loadStats();
    data.global.songsCompleted = (data.global.songsCompleted || 0) + 1;
    saveStats(data);
  } catch (e) {
    console.error('⚠️ [STATS] Error in incrementSongsCompleted:', e.message);
  }
}

// ─── Playlist interaction counters ─────────────────────────

/**
 * Record a playlist addition (additions only, not removals).
 * @param {string} userId
 * @param {'server'|'personal'} type
 * @param {object} discordUser - Optional, user's Discord info
 */
function recordPlaylistAdd(userId, type, discordUser = null) {
  try {
    if (!userId || !type) return;
    const data = loadStats();
    ensureUser(data, userId, discordUser);
    if (type === 'server') {
      data.users[userId].serverPlaylistAdds = (data.users[userId].serverPlaylistAdds || 0) + 1;
    } else if (type === 'personal') {
      data.users[userId].personalPlaylistAdds = (data.users[userId].personalPlaylistAdds || 0) + 1;
    }
    saveStats(data);
  } catch (e) {
    console.error('⚠️ [STATS] Error in recordPlaylistAdd:', e.message);
  }
}

// Named exports only: a second (default) export listing the same functions has
// to be kept in sync by hand, and forgetting one fails silently at runtime.
export {
  // Listening timers
  startListening,
  stopListening,
  startAllListeners,
  stopAllListeners,
  flushGuildAndSave,
  flushAllGuildsAndSave,
  flushPendingAndSave,

  // Song counters
  incrementSongsCompleted,

  // Playlist counters
  recordPlaylistAdd,

  // Song tracking
  recordSongStart,
  computeTopSongs
};
