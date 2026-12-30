// Replays today's (KST) missed rounds through run-job. launchd runs this every 5 minutes; run-job leaves a round
// "missed" while no model is reachable and claims it just before the agent starts, so it runs at most once.
import {iyenHome} from '../../runtime/home.mjs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {kstDay} from '../../runtime/kst.mjs';
import {listRounds} from './missed-runs.mjs';

const root = process.env.DORI_CRON_ROOT ?? iyenHome()+'/cron';
for (const {job, round, status} of listRounds(join(root, 'state'))) {
  if (status !== 'missed' || !round.startsWith(`${kstDay()}T`)) continue;
  spawnSync('/bin/bash', [join(root, 'bin/run-job'), job, '--replay', round], {stdio: 'inherit'});
}
