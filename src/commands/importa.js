import path from 'path';
import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { loadDatabase, saveDatabase, getUserData, getUserPlaylistNames, validatePlaylistName } from '../database/playlists.js';
import { listLocalFolders, scanLocalFolder } from '../utils/localTracks.js';
import { areSameSong } from '../utils/sanitize.js';
import { filterPlayableSongs } from '../queue/QueueManager.js';
import { generatePlaylistView } from '../ui/index.js';
import { MAX_PLAYLIST_NAME_LENGTH, MAX_PLAYLISTS_PER_USER, MAX_SONG_DURATION_SECONDS } from '../../config/index.js';
import * as msg from '../ui/messages.js';

// Option names. Must match the ones registered by deploy-commands.js, which
// builds the payload from this very definition.
const FOLDER_OPTION = 'cartella';
const PLAYLIST_OPTION = 'playlist';

// Discord limits on autocomplete: at most 25 choices, names and values of at
// most 100 characters
const MAX_CHOICES = 25;
const MAX_CHOICE_LENGTH = 100;

const data = new SlashCommandBuilder()
  .setName('importa')
  .setDescription('Aggiunge a una tua playlist i file audio caricati sul server')
  .addStringOption(option => option
    .setName(FOLDER_OPTION)
    .setDescription('Cartella con i file da importare')
    .setRequired(true)
    .setAutocomplete(true))
  .addStringOption(option => option
    .setName(PLAYLIST_OPTION)
    .setDescription('Playlist di destinazione, nuova o esistente (di base: il nome della cartella)')
    .setRequired(false)
    .setMaxLength(MAX_PLAYLIST_NAME_LENGTH)
    .setAutocomplete(true));

/**
 * Playlist name used when none is given: the folder's own name, adjusted to
 * the rules validatePlaylistName() enforces (no underscores, length limit).
 * @param {string} folder - '/'-separated folder path
 * @returns {string}
 */
function defaultPlaylistName(folder) {
  return path.posix.basename(folder)
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PLAYLIST_NAME_LENGTH)
    .trim();
}

/**
 * Up to MAX_CHOICES of `values` containing what has been typed so far.
 * @param {string[]} values
 * @param {string} typed
 * @returns {{name: string, value: string}[]}
 */
function matchingChoices(values, typed) {
  const needle = typed.trim().toLowerCase();
  return values
    .filter(value => value.length <= MAX_CHOICE_LENGTH && value.toLowerCase().includes(needle))
    .slice(0, MAX_CHOICES)
    .map(value => ({ name: value, value }));
}

/**
 * @param {import('discord.js').AutocompleteInteraction} interaction
 */
async function autocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  let values = [];
  if (focused.name === FOLDER_OPTION) {
    values = await listLocalFolders();
  } else if (focused.name === PLAYLIST_OPTION) {
    values = getUserPlaylistNames(loadDatabase(), interaction.user.id);
  }
  await interaction.respond(matchingChoices(values, focused.value));
}

/**
 * Imports every track of a folder into one of the user's playlists, creating
 * it if needed. Tracks already in it are skipped, so running the import again
 * after adding files to the folder only brings in the new ones.
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 */
async function execute(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Only the folders the autocomplete offers are accepted: a typed value is a
  // path inside the music folder, and nothing else may be read.
  const folder = interaction.options.getString(FOLDER_OPTION);
  if (!(await listLocalFolders()).includes(folder)) {
    return interaction.editReply(msg.LOCAL_FOLDER_NOT_FOUND);
  }

  const requestedName = (interaction.options.getString(PLAYLIST_OPTION) || '').trim();
  const plName = requestedName || defaultPlaylistName(folder);
  const validation = validatePlaylistName(plName);
  if (!validation.valid) return interaction.editReply(`❌ ${validation.error}`);

  const scan = await scanLocalFolder(folder);
  if (!scan) return interaction.editReply(msg.LOCAL_FOLDER_NOT_FOUND);
  if (scan.songs.length === 0) return interaction.editReply(msg.LOCAL_FOLDER_EMPTY);

  // The queue would refuse the over-long ones anyway: never save them
  const maxMinutes = MAX_SONG_DURATION_SECONDS / 60;
  const { accepted, tooLong, live } = filterPlayableSongs(scan.songs);
  if (accepted.length === 0) return interaction.editReply(msg.allSongsRejected(maxMinutes));

  // The database is read only now: nothing awaits from here on, so no other
  // interaction can change the playlists between this read and the save.
  const db = loadDatabase();
  const userData = getUserData(db, interaction.user.id);
  // Same name rule as playlist creation: names are unique regardless of case
  const existingName = Object.keys(userData.playlists).find(n => n.toLowerCase() === plName.toLowerCase());
  if (!existingName && Object.keys(userData.playlists).length >= MAX_PLAYLISTS_PER_USER) {
    return interaction.editReply(msg.playlistLimitReached(MAX_PLAYLISTS_PER_USER));
  }
  const targetName = existingName || plName;
  if (!existingName) userData.playlists[targetName] = [];

  const playlist = userData.playlists[targetName];
  const toAdd = accepted.filter(song => !playlist.some(saved => areSameSong(saved.url, song.url)));
  toAdd.forEach(song => playlist.push(song));
  userData.activePlaylist = targetName;
  saveDatabase(db);

  const content = msg.localTracksImported(targetName, toAdd.length, accepted.length - toAdd.length, scan.unreadable)
    + msg.rejectedSongsNotice(tooLong, live, maxMinutes);
  const view = generatePlaylistView('likes', interaction.user.id, 0, targetName);
  return interaction.editReply({ content, embeds: view.embeds, components: view.components });
}

export { data, execute, autocomplete };
