// Prints a LaunchAgent source as this machine should install it:
//   node runtime/plist.mjs runtime/launchd/<label>.plist > ~/Library/LaunchAgents/<label>.plist
// The sources name ~/.dori. After the move to ~/.iyen the paths are rewritten as `home-move.mjs move` rewrote the
// installed ones (state to ~/.iyen, code to the checkout), so installing again does not go back.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rewrite } from './home-move.mjs';

const [source] = process.argv.slice(2);
if (!source) {
  console.error('usage: plist.mjs <source.plist>');
  process.exit(2);
}
const text = readFileSync(source, 'utf8').replaceAll('__HOME__', homedir());
process.stdout.write(existsSync(join(homedir(), '.iyen/.home')) ? rewrite(text) : text);
