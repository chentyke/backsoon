import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import semver from 'semver';
import { entry, read, version, withFileLock } from './store.js';

const exec = promisify(execFile);
const registry = 'https://registry.npmjs.org';
const root = path.dirname(entry);

// Only replace the installation whose launcher points here. In particular,
// npm link, npx, project dependencies and source checkouts are not installs.
export function installation(dir = root, home = os.homedir()) {
  dir = fs.realpathSync(dir);
  const prefix = path.resolve(dir, '../../..');
  const global = dir === path.join(prefix, 'lib/node_modules/backsoon');
  const local = dir === path.join(fs.realpathSync(home), '.local/share/backsoon/source');
  if ((!global && !local) || fs.existsSync(path.join(dir, '.git'))) return null;
  const bin = path.join(global ? prefix : path.join(home, '.local'), 'bin/backsoon');
  try {
    if (fs.realpathSync(bin) !== path.join(dir, 'backsoon')) return null;
    return global ? 'npm' : 'local';
  } catch {
    return null;
  }
}

export function newerRelease(current, latest) {
  return typeof latest === 'string' && semver.valid(latest) === latest &&
    !semver.prerelease(latest) && semver.valid(current) && semver.gt(latest, current) ? latest : null;
}

async function latestRelease() {
  const res = await fetch(registry + '/backsoon/latest', { signal: AbortSignal.timeout(4000), redirect: 'error' });
  if (!res.ok) throw Error('Registry unavailable');
  const pkg = await res.json();
  if (pkg.name !== 'backsoon' || !semver.valid(pkg.version)) throw Error('Invalid release');
  return newerRelease(version, pkg.version);
}

// Stage on the same filesystem. Keep the entry path, skill links and hooks
// stable. An interrupted download or failed validation leaves the old CLI usable.
async function install(latest, kind, stateDir, restart) {
  const parent = path.dirname(root);
  const stage = fs.mkdtempSync(path.join(parent, '.backsoon-'));
  const next = path.join(stage, 'lib/node_modules/backsoon');
  const previous = kind === 'local' ? path.join(parent, 'source-' + version + '-' + stage.slice(-6)) : path.join(stage, 'previous');
  const options = { cwd: stage, timeout: 15000 };
  try {
    await exec('npm', ['install', '--global', '--prefix', stage, '--registry', registry,
      '--prefer-online', '--no-fund', '--no-audit', '--ignore-scripts', '--engine-strict', 'backsoon@' + latest],
      { ...options, timeout: 120000 });
    const { stdout } = await exec(process.execPath, [path.join(next, 'backsoon'), '--version'], options);
    if (stdout.trim() !== latest) throw Error('Unexpected version');
    await withFileLock(path.join(stateDir, 'panel-start.lock'), async () => {
      if (installation() !== kind || read(path.join(root, 'package.json')).version !== version)
        throw Error('Installation changed');
      fs.renameSync(root, previous);
      try {
        fs.renameSync(next, root);
        await exec(process.execPath, [path.join(root, 'src/postinstall.js')],
          { ...options, env: { ...process.env, npm_config_global: 'true' } });
        await restart();
      } catch (error) {
        if (fs.existsSync(root)) fs.renameSync(root, next);
        fs.renameSync(previous, root);
        throw error;
      }
    });
  } finally {
    if (!fs.existsSync(path.join(stage, 'previous')) || fs.existsSync(root))
      fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function panelUpdater(stateDir, restart) {
  let check, expires = 0, pending;
  async function available() {
    if (!installation()) return null;
    if (Date.now() >= expires) {
      expires = Date.now() + 3600000;
      check = latestRelease().catch(() => {
        expires = Date.now() + 300000;
        return null;
      });
    }
    return check;
  }
  return {
    available,
    install(expected) {
      if (pending) return pending;
      pending = withFileLock(path.join(stateDir, 'update.lock'), async () => {
        const kind = installation();
        if (!kind || !expected || expected !== await available() || expected !== await latestRelease())
          throw Error('Release changed');
        await install(expected, kind, stateDir, restart);
        return expected;
      }).finally(() => { pending = null; expires = 0; });
      return pending;
    },
  };
}
