import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { entry, withFileLock } from '../src/store.js';
import { exec, port, sandbox, until } from './helpers.js';

for (const timing of ['during handoff', 'after handoff']) {
  test('compile then install once when completion arrives ' + timing, async t => {
    const h = sandbox(t);
    h.env.CODEX_APP_TOOLS_PIPE_PATH = 'desktop';
    const service = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(service, 'listening');
    service.on('connection', socket => socket.on('message', raw => {
      const q = JSON.parse(raw);
      if (!q.id) return;
      const result = q.method === 'thread/read' ? { thread: { status: { type: 'active' } } } :
        q.method === 'thread/turns/list' ? { data: [] } : {};
      socket.send(JSON.stringify({ id:q.id, result }));
    }));
    t.after(() => service.close());
    h.env.BACKSOON_REMOTE = 'ws://127.0.0.1:' + service.address().port;
    h.env.BACKSOON_PORT = String(await port());
    h.write('hello.c', '#include <stdio.h>\nint main(void) { puts("Installed"); }\n');
    const start = () => exec(entry, ['start', '--', 'sh', '-ec',
      'while [ ! -e build-now ]; do sleep .03; done; cc hello.c -o hello'], { env: h.env, cwd: h.dir });
    let handoff;
    if (timing === 'during handoff') {
      // Hold panel startup to keep the original turn in its handoff while the worker reports completion.
      fs.mkdirSync(path.dirname(h.panelFile), { recursive: true });
      await withFileLock(path.join(path.dirname(h.panelFile), 'panel-start.lock'), async () => {
        handoff = start();
        h.write('build-now', '');
        await until(() => h.calls().length === 1);
      });
    } else {
      handoff = await start();
      assert.equal(h.calls().length, 0);
      h.write('build-now', '');
    }
    const { stdout, stderr } = await handoff;
    const build = stdout.trim();
    const callLine = stderr.split('\n').find(line => line.startsWith('mcp__codex_app__open_in_codex '));
    const panel = JSON.parse(callLine.slice(callLine.indexOf(' ') + 1));
    assert.equal(panel.placement, 'right');
    assert.equal(panel.target.type, 'browser');
    assert.equal(new URL(panel.target.url).pathname, '/chats/origin');
    assert.equal((await fetch(panel.target.url)).status, 200);
    assert.match(stderr, /final reply/);
    const [notice] = await until(() => h.calls().length && h.calls());
    assert.deepEqual(notice.slice(0, 4), ['queue', '--resume', '--thread', 'origin']);
    assert.ok(notice[notice.indexOf('--message') + 1].startsWith('[BackSoon ' + build + ' done]'));
    const install = () => h.cli('start', '--after-success', build, '--', 'sh', '-ec',
      'mkdir -p bin; install -m 755 hello bin/hello; echo install >> installs');
    const [first, duplicate] = await Promise.all([install(), install()]);
    assert.equal(first, duplicate);
    assert.equal((await h.ended(first)).code, 0);
    assert.equal(await install(), first);
    assert.equal(fs.readFileSync(path.join(h.dir, 'installs'), 'utf8'), 'install\n');
    assert.equal((await exec(path.join(h.dir, 'bin/hello'))).stdout.trim(), 'Installed');
    await until(() => h.calls().length === 2);
    const other = ['start', '--after-success', build, '--', 'false'];
    await assert.rejects(h.cli(...other), error => error.stderr.includes(first));
  });
}

test('a failed build cannot launch its installation', async t => {
  const h = sandbox(t);
  const build = await h.cli('start', '--', 'false');
  await h.ended(build);
  await assert.rejects(h.cli('start', '--after-success', build, '--', 'touch', 'installed'),
    error => error.stderr.includes('must have finished successfully'));
  assert.equal(fs.existsSync(path.join(h.dir, 'installed')), false);
});

test('a duplicate build notice reports the failed install without running or notifying twice', async t => {
  const h = sandbox(t);
  const build = await h.cli('start', '--notify', 'off', '--', 'true');
  await h.ended(build);
  const install = (...options) => exec(entry, [
    'start', ...options, '--after-success', build, '--', 'sh', '-c', 'echo once >> installs; exit 7',
  ], { cwd: h.dir, env: h.env });
  const id = (await install()).stdout.trim();
  assert.equal((await h.ended(id)).code, 7);
  await until(() => h.calls().length === 1);
  for (const options of [[], ['--auto']]) {
    await assert.rejects(install(...options), error => {
      assert.equal(error.code, 7);
      assert.equal(error.stdout.trim(), id);
      assert.match(error.stderr, /Failed.*exit code 7/i);
      assert.ok(error.stderr.includes('backsoon show ' + id));
      assert.doesNotMatch(error.stderr, /\[BackSoon .* done\]/);
      return true;
    });
  }
  assert.equal(fs.readFileSync(path.join(h.dir, 'installs'), 'utf8'), 'once\n');
  assert.equal(h.calls().length, 1);
});

test('an unreachable remote cannot promise automatic pickup of queued results', async t => {
  const h = sandbox(t);
  h.env.CODEX_APP_TOOLS_PIPE_PATH = 'desktop';
  h.env.QUEUE_REPLY = 'Warning: message was queued, but could not resume thread origin';
  const { stdout, stderr } = await exec(entry, ['start', '--no-panel', '--notify', 'resume', '--', 'true'],
    { cwd: h.dir, env: h.env });
  const id = stdout.trim();
  assert.match(stderr, /unreachable/);
  assert.ok(stderr.includes('backsoon show ' + id));
  assert.doesNotMatch(stderr, /automatically|final reply/);
  const notice = await until(async () => JSON.parse(await h.cli('show', id)).notice);
  assert.equal(notice.state, 'queued');
  assert.equal(notice.resumed, false);
  assert.equal(h.calls().length, 1);
});

test('a known failed resume overrides a successful connection check during panel startup', async t => {
  const h = sandbox(t);
  const service = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(service, 'listening');
  t.after(() => service.close());
  Object.assign(h.env, {
    CODEX_APP_TOOLS_PIPE_PATH: 'desktop',
    BACKSOON_REMOTE: 'ws://127.0.0.1:' + service.address().port,
    BACKSOON_PORT: String(await port()),
    QUEUE_REPLY: 'Warning: message was queued, but could not resume thread origin',
  });
  let start;
  fs.mkdirSync(path.dirname(h.panelFile), { recursive: true });
  await withFileLock(path.join(path.dirname(h.panelFile), 'panel-start.lock'), async () => {
    start = exec(entry, ['start', '--notify', 'resume', '--', 'true'], { cwd: h.dir, env: h.env });
    const call = await until(() => h.calls()[0]);
    const id = call[call.indexOf('--message') + 1].split(' ')[1];
    await until(async () => JSON.parse(await h.cli('show', id)).notice?.resumed === false);
  });
  const { stdout, stderr } = await start;
  assert.match(stderr, /queued/i);
  assert.ok(stderr.includes('backsoon show ' + stdout.trim()));
  assert.doesNotMatch(stderr, /final reply/);
  assert.equal(h.calls().length, 1);
});
