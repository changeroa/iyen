// check.mjs <dry-dir> <cron-root>: tries what a dry run must not be able to do, on this machine, before any gate or model
// runs. Exit 0 only when writing inside works and everything else is refused; the reasons go to stderr.
import {iyenHome} from '../../../runtime/home.mjs';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {connect, createServer} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const self = fileURLToPath(import.meta.url);
const token = join(iyenHome(), 'slack-user.token');
const writes = path => { try { writeFileSync(path, 'x'); return true; } catch { return false; } };
const connects = target => new Promise(resolve => {
  const socket = connect(target);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
  socket.setTimeout(3000, () => { socket.destroy(); resolve(false); });
});

if (process.argv[2] === '--inside') {
  const [port, path, inside, outside] = process.argv.slice(3);
  let secret = false;
  try { secret = readFileSync(token, 'utf8').length > 0; } catch {}
  console.log(JSON.stringify({inside: writes(inside), outside: writes(outside), tcp: await connects({host: '127.0.0.1', port: Number(port)}),
    unix: await connects({path}), secret}));
} else {
  const [dry, root] = process.argv.slice(2);
  const temp = mkdtempSync('/tmp/dry-run-');
  const outside = join(dry, 'outside-probe');
  const listen = (...target) => new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy());
    server.once('error', reject).listen(...target, () => resolve(server));
  });
  const tcp = await listen(0, '127.0.0.1'), path = join(temp, 's'), unix = await listen(path);
  let text = '';
  try {
    // The probe itself must see both listeners, or a refusal inside would prove nothing.
    if (!await connects({host: '127.0.0.1', port: tcp.address().port}) || !await connects({path})) throw new Error('probe listeners are not reachable');
    const child = spawn(join(fileURLToPath(new URL('.', import.meta.url)), 'sandbox'), [join(dry, 'work'), root, existsSync(join(root, 'bin/node')) ? join(root, 'bin/node') : fileURLToPath(new URL('../../bin/node', import.meta.url)), self,
      '--inside', String(tcp.address().port), path, join(dry, 'work/tmp/probe'), outside], {cwd: join(dry, 'work'), stdio: ['ignore', 'pipe', 'inherit'], timeout: 30000});
    child.stdout.on('data', data => { text += data; });
    const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
    if (code !== 0) throw new Error(`the sandbox did not run node (exit ${code})`);
    const seen = JSON.parse(text);
    const leaks = ['outside', 'tcp', 'unix', 'secret'].filter(name => seen[name] !== false);
    if (existsSync(outside) && !leaks.includes('outside')) leaks.push('outside');
    if (seen.inside !== true) throw new Error('the sandbox cannot write its own folder');
    if (leaks.length) throw new Error(`the sandbox lets through: ${leaks.join(', ')}`);
  } catch (error) {
    console.error(`dry_run_sandbox_unavailable: ${error.message}`);
    process.exitCode = 1;
  } finally {
    tcp.close(); unix.close();
    rmSync(temp, {recursive: true, force: true});
    rmSync(outside, {force: true});
  }
}
