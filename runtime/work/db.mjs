// One connection to the work database. The password file has one line, host:port:database:user:password, as make-accounts.sh writes it.
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import tls from 'node:tls';
import pg from 'pg';

const at = path => path.replace(/^~(?=\/)/, homedir());
export async function connect({host, port = 5432, database = 'work', user, passfile, ca}, onLost = () => {}) {
  const socket = host.startsWith('/');
  if (!socket && !ca) throw new Error('db_ca_required');
  const client = new pg.Client({
    host, port, database, user, connectionTimeoutMillis: 5000, statement_timeout: 10_000, query_timeout: 15_000, keepAlive: true,
    ...(passfile ? {password: readFileSync(at(passfile), 'utf8').trim().split(':').at(-1)} : {}),
    // The server is named by its address, which pg does not pass on for the certificate check.
    ...(socket ? {} : {ssl: {ca: readFileSync(at(ca), 'utf8'), checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert)}}),
  });
  client.on('error', onLost);
  client.on('end', onLost);
  try { await client.connect(); } catch (error) { client.end().catch(() => {}); throw error; }
  return {
    query: async (text, values) => (await client.query(text, values)).rows,
    end: () => client.end().catch(() => {}),
  };
}
