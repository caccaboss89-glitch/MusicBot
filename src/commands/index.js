import * as playCommand from './play.js';
import * as importaCommand from './importa.js';

// Keyed by slash command name: the interaction dispatcher looks commands up here
// (`execute`, plus `autocomplete` for commands with autocompleted options), and
// deploy-commands.js registers every `data` it finds.
export const play = { data: playCommand.data, execute: playCommand.execute };
export const importa = {
  data: importaCommand.data,
  execute: importaCommand.execute,
  autocomplete: importaCommand.autocomplete
};
