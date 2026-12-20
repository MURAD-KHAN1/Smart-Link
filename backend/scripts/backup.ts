import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { chmod, mkdir, readFile, writeFile, readdir, stat, lstat, realpath, rm, rmdir, mkdtemp } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { userInfo } from 'node:os';
import mongoose from 'mongoose';
import { decryptBackup, encryptBackup, isolatedRestoreUri } from './backupCrypto.js';

const limit = 256 * 1024 * 1024;
async function privatePath(target: string, directory: boolean) {
  if (process.platform !== 'win32') { await chmod(target, directory ? 0o700 : 0o600); return; }
  const identity = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${userInfo().username}` : userInfo().username;
  await promisify(execFile)('icacls.exe', [target, '/inheritance:r', '/grant:r', `${identity}:${directory ? '(OI)(CI)F' : 'F'}`], { windowsHide: true });
}
async function runTool(tool: string, args: string[], input?: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(tool, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = []; let bytes = 0;
    const timer = setTimeout(() => { child.kill(); reject(new Error('Database tool timed out')); }, 10 * 60000);
    child.on('error', () => { clearTimeout(timer); reject(new Error('Database tool unavailable')); });
    child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > limit) { child.kill(); reject(new Error('Backup exceeds 256 MB limit')); } else chunks.push(chunk); });
    child.stdin.on('error', () => undefined);
    child.on('close', code => { clearTimeout(timer); if (code === 0) resolve(Buffer.concat(chunks)); else reject(new Error('Database tool failed; inspect configuration privately')); });
    child.stdin.end(input);
  });
}
async function main() {
  const mode = process.argv[2];
  if (!['create', 'verify', 'restore-test'].includes(mode)) throw new Error('Use create, verify or restore-test');
  const root = await realpath(path.resolve(__dirname, path.basename(path.dirname(__dirname)) === 'dist' ? '../../..' : '../..'));
  const configured = process.env.BACKUP_DIRECTORY;
  if (!configured || !path.isAbsolute(configured)) throw new Error('Set an absolute BACKUP_DIRECTORY outside the repository');
  await mkdir(configured, { recursive: true, mode: 0o700 });
  const directory = await realpath(configured);
  const relative = path.relative(root, directory);
  if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) throw new Error('Backups must be outside the repository');
  await privatePath(directory, true);
  const keyPath = process.env.BACKUP_KEY_FILE;
  if (!keyPath || !path.isAbsolute(keyPath)) throw new Error('Set an absolute BACKUP_KEY_FILE outside backup storage and repository');
  const keyReal = await realpath(keyPath);
  for (const parent of [root, directory]) { const rel = path.relative(parent, keyReal); if (!rel || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))) throw new Error('Keep backup keys separate from repository and backup storage'); }
  await privatePath(keyReal, false);
  const keyText = (await readFile(keyReal, 'utf8')).trim();
  if (!/^[a-f\d]{64}$/i.test(keyText)) throw new Error('Key file must contain 64 random hex characters');
  const key = Buffer.from(keyText, 'hex');
  if (mode !== 'create') {
    const name = process.argv[3];
    if (!name || !/^wifi-\d{13}-[a-f\d]{16}\.enc$/.test(name)) throw new Error('Supply a generated backup filename only');
    const target = path.join(directory, name);
    if ((await stat(target)).size > limit + 32) throw new Error('Backup exceeds limit');
    const decoded = JSON.parse(decryptBackup(await readFile(target), key).toString('utf8')) as { source: string; archive: string; createdAt: string };
    if (!/^wifi_?app_(?:dev|prod|test_[a-f\d_]+)$/.test(decoded.source)) throw new Error('Unrecognized source namespace');
    if (mode === 'verify') { console.info('Backup authentication and integrity verified'); return; }
    const uri = process.env.RESTORE_TEST_URI ?? '';
    const database = isolatedRestoreUri(uri);
    const connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    try { if ((await connection.db!.listCollections().toArray()).length) throw new Error('Restore target must be empty'); } finally { await connection.close(); }
    await runTool(process.env.MONGORESTORE_PATH || 'mongorestore', ['--uri', uri, '--archive', '--gzip', '--nsFrom', `${decoded.source}.*`, '--nsTo', `${database}.*`, '--stopOnError'], Buffer.from(decoded.archive, 'base64'));
    console.info('Isolated restore completed; validate record counts and application behavior separately'); return;
  }
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is required');
  const source = uri.split('?')[0].split('/').at(-1)!;
  if (!/^wifi_?app_(?:dev|prod|test_[a-f\d_]+)$/.test(source)) throw new Error('Unrecognized source namespace');
  const work = await mkdtemp(path.join(directory, 'backup-config-'));
  try {
    await privatePath(work, true);
    const config = path.join(work, 'tools.yml');
    await writeFile(config, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600, flag: 'wx' }); await privatePath(config, false);
    const dump = await runTool(process.env.MONGODUMP_PATH || 'mongodump', ['--config', config, '--archive', '--gzip', '--numParallelCollections', '1']);
    const payload = Buffer.from(JSON.stringify({ source, createdAt: new Date().toISOString(), archive: dump.toString('base64') }));
    if (payload.length > limit) throw new Error('Encoded backup exceeds limit');
    const encrypted = encryptBackup(payload, key); decryptBackup(encrypted, key);
    const filename = `wifi-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.enc`;
    await writeFile(path.join(directory, filename), encrypted, { mode: 0o600, flag: 'wx' }); await privatePath(path.join(directory, filename), false);
    decryptBackup(await readFile(path.join(directory, filename)), key);
    const retention = Number(process.env.BACKUP_RETENTION_DAYS ?? 14);
    if (!Number.isInteger(retention) || retention < 1 || retention > 3650) throw new Error('Retention must be 1–3650 days');
    for (const name of await readdir(directory)) {
      if (!/^wifi-\d{13}-[a-f\d]{16}\.enc$/.test(name)) continue;
      const candidate = path.join(directory, name); const info = await lstat(candidate);
      if (info.isFile() && !info.isSymbolicLink() && info.mtimeMs < Date.now() - retention * 86400000) await rm(candidate);
    }
    console.info(`Encrypted backup created: ${filename}`);
  } finally { await rm(path.join(work, 'tools.yml'), { force: true }); await rmdir(work); }
}
main().catch(() => { console.error('Backup operation failed. Check private configuration, utility availability, space and permissions. No credentials are logged.'); process.exitCode = 1; });
