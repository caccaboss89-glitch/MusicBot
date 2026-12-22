/**
 * src/ui/embeds.js
 * Functions for creating Discord embeds
 */

import fs from 'fs';
import { AttachmentBuilder, EmbedBuilder } from 'discord.js';
import { displayTitle, songLinkUrl, isLocalTrackUrl } from '../utils/sanitize.js';
import { localCoverName, localCoverPath } from '../utils/localTracks.js';
import { librarySongState } from '../utils/libraryCache.js';
import { getCurrentSong } from '../queue/QueueManager.js';
import {
  NO_SONGS, ADD_SONGS_TO_START, NOW_PLAYING, REQUESTED_BY, SONG_SOURCE, SONG_SOURCE_LABELS,
  QUEUE_FINISHED, QUEUE_FINISHED_HINT, LAST_PLAYED, ADD_SONGS_TO_RESTART,
  UNKNOWN_SONG, PLAYBACK_ERROR_TITLE, PLAYBACK_ERROR_WILL_SKIP, PLAYBACK_ERROR_GAVE_UP
} from './messages.js';

// How an embed points at a file uploaded with its own message
const ATTACHMENT_SCHEME = 'attachment://';

/**
 * Thumbnail of a song. A local track shows its cover, which an embed can only
 * reference as an attachment of the same message: withCoverFiles() uploads it.
 * @param {Object} song
 * @returns {string|null}
 */
function songThumbnail(song) {
  if (!isLocalTrackUrl(song.url)) return song.thumbnail;
  const cover = localCoverName(song.url);
  return cover ? ATTACHMENT_SCHEME + cover : null;
}

/**
 * Completes a message payload with the cover files its embeds reference.
 * Every payload holding these embeds must go through here before being sent or
 * edited in.
 *
 * Always returns a new object, with `attachments: []`: on an edit that drops
 * the files attached before, so a dashboard moving to another song never keeps
 * the previous cover. discord.js appends the uploaded files to that very array,
 * which is why the result must not be reused for a second send.
 * A cover that can no longer be read costs the embed its thumbnail, not the message.
 * @param {{embeds?: EmbedBuilder[]}} payload
 * @returns {Object}
 */
function withCoverFiles(payload) {
  const files = [];
  for (const embed of payload.embeds || []) {
    const thumbnail = embed.data.thumbnail?.url;
    if (!thumbnail || !thumbnail.startsWith(ATTACHMENT_SCHEME)) continue;
    const name = thumbnail.slice(ATTACHMENT_SCHEME.length);
    try {
      files.push(new AttachmentBuilder(fs.readFileSync(localCoverPath(name)), { name }));
    } catch (e) {
      console.warn(`⚠️ [EMBED] Cover ${name} unreadable, sending without it: ${e.message}`);
      embed.setThumbnail(null);
    }
  }
  return { ...payload, files, attachments: [] };
}

/**
 * Creates the current song embed
 * @param {Object} serverQueue - Server queue
 * @returns {EmbedBuilder} Current song embed
 */
function createCurrentSongEmbed(serverQueue) {
  let song = null;

  try {
    if (serverQueue) {
      song = getCurrentSong(serverQueue);
    }
  } catch (e) {
    console.error('[EMBED] Error determining current song:', e);
  }

  if (!song || !song.url) {
    return new EmbedBuilder()
      .setColor(0x555555)
      .setTitle(NO_SONGS)
      .setDescription(ADD_SONGS_TO_START);
  }

  const embed = new EmbedBuilder()
    .setColor(song.isLive ? 0xFF0000 : 0x0099FF)
  // "🎶 Now Playing" as header (author): the TITLE of the embed becomes the song.
  // Discord does NOT interpret markdown in embed titles, so the title is
  // shown RAW (even with ** or other symbols) without breaking and without visible backslashes,
  // and is clickable thanks to setURL() (local tracks have no page to link).
    .setAuthor({ name: NOW_PLAYING })
    .setTitle(displayTitle(song.title))
    .setURL(songLinkUrl(song.url))
    .setThumbnail(songThumbnail(song))
    .addFields(
      { name: REQUESTED_BY, value: `<@${song.requester}>`, inline: true },
      { name: SONG_SOURCE, value: SONG_SOURCE_LABELS[librarySongState(song.url)], inline: true }
    );

  // Loading footer (set by SkipManager during loading)
  if (serverQueue && serverQueue.loadingFooter) {
    embed.setFooter({ text: serverQueue.loadingFooter });
  }

  return embed;
}

/**
 * Creates finished queue embed
 * @param {Object|null} lastSong - Last played song
 * @returns {EmbedBuilder} Finished queue embed
 */
function createFinishedEmbed(lastSong) {
  const embed = new EmbedBuilder()
    .setColor(0x555555)
    .setAuthor({ name: QUEUE_FINISHED })
    .setThumbnail(lastSong ? songThumbnail(lastSong) : null)
    .setFooter({ text: QUEUE_FINISHED_HINT });

  if (lastSong) {
    // Raw and clickable title (see note in createCurrentSongEmbed): no masked link.
    embed.setTitle(displayTitle(lastSong.title)).setURL(songLinkUrl(lastSong.url)).setDescription(LAST_PLAYED);
  } else {
    embed.setTitle(NO_SONGS).setDescription(ADD_SONGS_TO_RESTART);
  }

  return embed;
}

/**
 * Creates the embed warning that a song could not be played
 * @param {Object|null} song - Song that failed to stream
 * @param {boolean} willSkip - true if the next song is being started
 * @returns {EmbedBuilder} Playback error embed
 */
function createPlaybackErrorEmbed(song, willSkip = true) {
  const embed = new EmbedBuilder()
    .setColor(0xE74C3C)
    .setAuthor({ name: PLAYBACK_ERROR_TITLE })
    .setDescription(willSkip ? PLAYBACK_ERROR_WILL_SKIP : PLAYBACK_ERROR_GAVE_UP)
    .setThumbnail(song ? songThumbnail(song) : null);

  if (song) {
    // Raw and clickable title (see note in createCurrentSongEmbed): no masked link.
    embed.setTitle(displayTitle(song.title)).setURL(songLinkUrl(song.url));
  } else {
    embed.setTitle(UNKNOWN_SONG);
  }

  return embed;
}

export {
  createCurrentSongEmbed,
  createFinishedEmbed,
  createPlaybackErrorEmbed,
  withCoverFiles
};
