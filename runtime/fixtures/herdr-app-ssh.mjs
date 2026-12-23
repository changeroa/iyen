#!/usr/bin/env node
// Stands in for ssh to the owner's Mac. Like the real Herdr app 0.1.21, it answers before a tab is added or removed,
// and a space disappears with its last tab. APP_STATE holds the spaces; a command containing APP_FAILS is refused.
import {readFileSync, writeFileSync} from 'node:fs';

const file = process.env.APP_STATE, state = JSON.parse(readFileSync(file, 'utf8'));
const [verb, name, ...rest] = [...process.argv.at(-1).matchAll(/'([^']*)'/g)].map(m => m[1]);
const arg = key => rest[rest.indexOf('--' + key) + 1];
if (process.env.APP_FAILS && [verb, name, ...rest].join(' ').includes(process.env.APP_FAILS)) {
  console.error('refused');
  process.exit(1);
}
const drop = match => {
  for (const space of state.spaces) space.tabs = space.tabs.filter(tab => !match(tab));
  state.spaces = state.spaces.filter(space => space.tabs.length);
  if (!state.spaces.some(space => space.active) && state.spaces[0]) state.spaces[0].active = true;
};
const tab = (id, terminal) => ({id, terminals: [{terminal}]});
let answer = {ok: true};
if (verb === 'ls') {
  answer = {spaces: structuredClone(state.spaces)};
  for (const {add, remove, to} of state.pending.splice(0)) {
    if (remove) drop(t => t.terminals.some(x => x.terminal === remove));
    if (add) state.spaces.find(space => space.id === to)?.tabs.push(tab('tab-' + add, add));
  }
} else if (name === 'space.new') {
  answer = {space: 'space-' + arg('name'), tab: 'shell-' + arg('name')};
  state.spaces.push({id: answer.space, name: arg('name'), machine: arg('machine'), active: false, tabs: [tab(answer.tab, 'shell')]});
} else if (name === 'space.select') {
  if (!state.spaces.some(space => space.id === arg('id'))) throw new Error('no such space');
  for (const space of state.spaces) space.active = space.id === arg('id');
} else if (name === 'terminal.park') state.pending.push({remove: arg('terminal')});
else if (name === 'terminal.keep') state.pending.push({add: arg('terminal'), to: state.spaces.find(space => space.active).id});
else if (name === 'tab.close') drop(t => t.id === arg('id'));
else throw new Error('unknown command ' + name);
writeFileSync(file, JSON.stringify(state));
console.log(JSON.stringify(answer));
