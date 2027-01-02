// Job discovery and job-file rendering for cron/bin/run-job.
//   node jobs.mjs find <jobs-dir> <job>  -> prints the job directory (exit 64 when no root has <job>/job.env)
//   node jobs.mjs render <file>          -> prints the file as the job should see it
//   node jobs.mjs system                 -> prints the path of the rules every job gets
// Finding, reading and rendering are join points (cron.discover, cron.file, prompt.render); the personal aspect adds
// private jobs, private versions of job files and role IDs.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {joinPoint} from '../../runtime/aspects/index.mjs';
import {privateFile} from '../../runtime/aspects/personal.mjs';

export const findJob = joinPoint('cron.discover', (roots, job) =>
  roots.map(root => join(root, job)).find(dir => existsSync(join(dir, 'job.env'))));

export const readJobFile = joinPoint('cron.file', file => readFileSync(file, 'utf8'));
export const renderJobFile = joinPoint('prompt.render', text => text);
// run-job names the two folders; a prompt cannot use shell variables.
const folders = text => text.replace(/\{\{(state|code)\}\}/g, (all, name) => process.env[name === 'state' ? 'IYEN_DIR' : 'IYEN_CODE'] || all);

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, a, b] = process.argv.slice(2);
  if (command === 'find' && a && b) {
    const dir = findJob([a], b);
    if (!dir) process.exit(64);
    process.stdout.write(`${dir}\n`);
  } else if (command === 'render' && a) {
    process.stdout.write(folders(renderJobFile(readJobFile(a))));
  } else if (command === 'system') {
    process.stdout.write(`${privateFile('prompts/job-system.md') ?? fileURLToPath(new URL('./job-system.md', import.meta.url))}\n`);
  } else {
    process.stderr.write('usage: jobs.mjs find <jobs-dir> <job> | render <file> | system\n');
    process.exit(64);
  }
}
