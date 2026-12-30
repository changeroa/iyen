import {iyenHome} from './home.mjs';
import {readFile} from 'node:fs/promises';
export {atomic,json,locked,run} from './slack-common.mjs';
export const root=iyenHome();
export const configPath=()=>process.env.DORI_DISCORD_CONFIG??root+'/discord-runtime.json';
export async function config(){return JSON.parse(await readFile(configPath(),'utf8'));}
export async function token(){return (await readFile(root+'/discord.token','utf8')).trim();}
