import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { entry, read } from '../src/store.js';
import { installation, newerRelease } from '../src/update.js';
import { rulesLines } from '../src/web/i18n.js';
import { exec, port, sandbox } from './helpers.js';

test('only a newer stable npm version can replace an installed build', () => {
  for (const other of ['0.2.4', '0.2.3', '0.2.5-beta.1', '1.0.0+dev', 'latest', 'v1.0.0', null, 4])
    assert.equal(newerRelease('0.2.4+async.2', other), null);
  assert.equal(newerRelease('0.2.9+async.2', '0.2.10'), '0.2.10');
  assert.equal(newerRelease('0.2.10-rc.1', '0.2.10'), '0.2.10');
  assert.equal(installation(), null);
});

test('a private install requires the matching launcher and never replaces a checkout', t => {
  const h = sandbox(t), dir = path.join(h.dir, '.local/share/backsoon/source');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(h.dir, '.local/bin'));
  fs.writeFileSync(path.join(dir, 'backsoon'), '');
  assert.equal(installation(dir, h.dir), null);
  fs.symlinkSync(path.join(dir, 'backsoon'), path.join(h.dir, '.local/bin/backsoon'));
  assert.equal(installation(dir, h.dir), 'local');
  fs.mkdirSync(path.join(dir, '.git'));
  assert.equal(installation(dir, h.dir), null);
});

// Use real npm with a local tarball. No public release, user profile or
// global installation is changed. Only the registry responses are simulated.
test('panel stages a release, recovers on failure and restarts once at the same URL', async t => {
  const h = sandbox(t), repo = path.dirname(entry);
  const installed = path.join(h.dir, 'prefix/lib/node_modules/backsoon');
  const bin = path.join(h.dir, 'prefix/bin/backsoon');
  const release = path.join(h.dir, 'release');
  fs.mkdirSync(path.dirname(bin), {recursive:true});
  fs.mkdirSync(installed, {recursive:true});
  fs.symlinkSync(path.join(installed, 'backsoon'), bin);
  for (const file of ['src', 'backsoon', 'skills', 'brand'])
    fs.cpSync(path.join(repo, file), path.join(installed, file), { recursive:true });
  const pkg = read(path.join(repo, 'package.json'));
  fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ ...pkg, version:'0.2.4+async.2' }));
  fs.cpSync(installed, release, { recursive:true });
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(installed, 'node_modules'));
  // Install the published dependencies. Local file: dependencies create
  // relative symlinks which break when moved out of the staging prefix.
  fs.writeFileSync(path.join(release, 'package.json'), JSON.stringify({ ...pkg, version:'0.2.5' }));
  const pack = await exec('npm', ['pack', release, '--silent', '--ignore-scripts'], {cwd:h.dir});
  const archive = path.join(h.dir, pack.stdout.trim());
  const npm = (await exec('which', ['npm'])).stdout.trim();
  h.write('npm', '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args.pop() !== 'backsoon@0.2.5') process.exit(2);
    fs.appendFileSync(${JSON.stringify(path.join(h.dir,'installs'))}, JSON.stringify(args) + '\\n');
    // The local archive stands in for the fresh release. Reuse cached dependencies in tests.
    const localArgs = args.filter(arg => arg !== '--prefer-online');
    const result = require('node:child_process').spawnSync(${JSON.stringify(npm)},
      [...localArgs, '--prefer-offline', ${JSON.stringify(archive)}], { stdio:'inherit' });
    process.exit(result.status);
  `);
  fs.chmodSync(path.join(h.dir, 'npm'), 0o700);
  h.write('registry.mjs', `
    if (process.argv[2] === '_serve') globalThis.fetch = async url => {
      if (url !== 'https://registry.npmjs.org/backsoon/latest') throw Error('unexpected request');
      return Response.json({name:'backsoon',version:'0.2.5'});
    };
  `);
  Object.assign(h.env, { HOME:h.dir, BACKSOON_PORT:String(await port()),
    NODE_OPTIONS:'--import=' + pathToFileURL(path.join(h.dir, 'registry.mjs')) });
  const run = async (...args) => (await exec(bin, args, {env:h.env, cwd:h.dir})).stdout.trim();
  const base = await run('panel', '--all');
  const headers = { 'X-BackSoon-Panel':'1' };
  const info = async () => (await fetch(base+'api/version', {headers})).json();
  const available = async () => (await fetch(base+'api/update', {headers})).json();
  const { token, version } = await info();
  assert.equal(version, '0.2.4+async.2');
  assert.deepEqual(await available(), {latest:'0.2.5'});
  const post = (latest, extra) => fetch(base+'api/update', {
    method:'POST', body:JSON.stringify({latest}),
    headers:{...headers, Origin:new URL(base).origin, 'Content-Type':'application/json', 'X-BackSoon-Token':token, ...extra},
  });
  assert.equal((await post('0.2.5', {'X-BackSoon-Token':'wrong'})).status, 403);
  assert.equal((await post('0.2.5', {Origin:'https://example.org'})).status, 403);
  assert.equal((await post('0.2.3')).status, 409);
  assert.equal(fs.existsSync(path.join(h.dir,'installs')), false);
  const file = path.join(h.dir, 'AGENTS.md');
  h.write('AGENTS.md', '# My rules\n<!-- BackSoon: start -->');
  assert.equal((await post('0.2.5')).status, 409);
  assert.equal(await run('--version'), version);
  assert.equal(fs.readFileSync(file, 'utf8'), '# My rules\n<!-- BackSoon: start -->');
  h.write('AGENTS.md', '# My rules\n<!-- BackSoon: start -->\n執行指令前先估計耗時。\n<!-- BackSoon: end -->\nEnd');
  const id = await run('start', '--no-panel', '--notify', 'off', '--', 'sh', '-c', 'while [ ! -f done ]; do sleep .1; done');
  const before = read(h.panelFile).pid;
  const replies = await Promise.all([post('0.2.5'), post('0.2.5')]);
  for (const reply of replies) assert.deepEqual(await reply.json(), { version:'0.2.5' });
  const installs = fs.readFileSync(path.join(h.dir, 'installs'), 'utf8').trim().split('\n');
  assert.equal(installs.length, 2);
  for (const args of installs)
    assert.ok(JSON.parse(args).includes('--prefer-online'), 'Revalidate the npm index even when the cached list is still fresh');
  assert.equal(await run('--version'), '0.2.5');
  assert.equal(await run('panel', '--all'), base);
  assert.notEqual(read(h.panelFile).pid, before);
  assert.equal((await info()).version, '0.2.5');
  assert.deepEqual(await available(), {latest:null});
  assert.equal(fs.readFileSync(file,'utf8'), '# My rules\n' + rulesLines('zh-TW').join('\n') + '\nEnd');
  assert.equal((await (await fetch(base+'api/tasks/'+id)).json())[0].status, 'running');
  h.write('done','');
  assert.equal((await h.ended(id)).status, 'succeeded');
});
