import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { entry, save } from '../src/store.js';
import { exec, port, sandbox, until } from './helpers.js';

test('auto keeps a four-second command inline and returns failures without a panel or second delivery', async t => {
  const h = sandbox(t);
  h.env.CODEX_APP_TOOLS_PIPE_PATH = 'desktop';
  const run = command => exec(entry, ['start', '--auto', '--', 'sh', '-c', command], {cwd:h.dir, env:h.env});
  const success = await run('sleep 4; echo hello');
  assert.equal(success.stdout, 'hello\n');
  assert.match(success.stderr, /^\[BackSoon [a-f0-9]{12} done\] .*0\n$/);
  const id = success.stderr.split(' ')[1];
  assert.equal(h.state(id).status, 'succeeded');
  assert.equal(h.state(id).notify, 'off');
  await assert.rejects(run('echo diagnostic >&2; exit 7'), error => {
    assert.equal(error.code, 7);
    assert.equal(error.stdout, 'diagnostic\n');
    assert.match(error.stderr, /done\] .*7/);
    return true;
  });
  assert.equal(fs.existsSync(h.panelFile), false);
  assert.deepEqual(h.calls(), []);
});

test('verbose inline output ending with an ID stays separate from the completion marker', async t => {
  const h = sandbox(t);
  const label = 'ab12cd34ef56';
  const { stdout, stderr } = await exec(entry, ['start', '--auto', '--', process.execPath, '-e',
    "for (let i = 0; i < 99; i++) console.log('x'.repeat(700)); console.log('" + label + "')"],
    { cwd: h.dir, env: h.env });
  assert.equal(stdout, ('x'.repeat(700) + '\n').repeat(79) + label + '\n');
  const id = stderr.match(/^\[BackSoon ([a-f0-9]{12}) done\]/)[1];
  assert.notEqual(id, label);
  assert.equal(h.state(id).status, 'succeeded');
  assert.deepEqual(h.calls(), []);
});

test('an inline batch can trigger a short installation exactly once without notifications', async t => {
  const h = sandbox(t);
  h.env.CODEX_APP_TOOLS_PIPE_PATH = 'desktop';
  const run = (...args) => exec(entry, ['start', '--auto', ...args], { cwd: h.dir, env: h.env });
  const batch = await run('--batch', '--', 'echo', 'one', ':::', 'echo', 'two');
  const buildId = batch.stderr.match(/\[BackSoon ([a-f0-9]{12}) done\]/)[1];
  assert.deepEqual(h.state(buildId).batchResult, { total: 2, passed: 2, failed: 0 });
  const install = () => run('--after-success', buildId, '--', 'sh', '-c', 'echo done >> installs');
  const first = await install();
  const installId = first.stderr.match(/\[BackSoon ([a-f0-9]{12}) done\]/)[1];
  assert.equal((await install()).stdout.trim(), installId);
  assert.equal(fs.readFileSync(path.join(h.dir, 'installs'), 'utf8'), 'done\n');
  assert.equal(fs.existsSync(h.panelFile), false);
  assert.deepEqual(h.calls(), []);
});

test('auto waits ten seconds before switching to the panel and sends just one result', async t => {
  const h = sandbox(t);
  h.env.CODEX_APP_TOOLS_PIPE_PATH = 'desktop';
  h.env.BACKSOON_PORT = String(await port());
  const start = performance.now();
  const result = await exec(entry, ['start', '--auto', '--', 'sh', '-c',
    'echo once >> count; while [ ! -f release ]; do sleep .05; done; echo done'],
    {cwd:h.dir, env:h.env, timeout:20000});
  assert.ok(performance.now() - start >= 10000);
  const id = result.stdout.trim();
  assert.match(id, /^[a-f0-9]{12}$/);
  assert.match(result.stderr, /mcp__codex_app__open_in_codex/);
  assert.equal(h.state(id).status, 'running');
  assert.deepEqual(h.calls(), []);
  h.write('release', '');
  assert.equal((await h.ended(id)).code, 0);
  await until(() => h.calls().length);
  assert.equal(h.calls().length, 1);
  assert.ok(h.calls()[0].some(value => value.startsWith('[BackSoon ' + id + ' done]')));
  assert.equal(fs.readFileSync(path.join(h.dir,'count'),'utf8'), 'once\n');
});

test('auto only skips the wait for a history of slow runs or an early alert', async t => {
  const h = sandbox(t);
  for (const seconds of [9, 10]) {
    for (let i = 1; i <= 3; i++) {
      const dir = path.join(h.env.BACKSOON_HOME, String(seconds * 10 + i).padStart(12, '0'));
      fs.mkdirSync(dir, {recursive:true});
      save(path.join(dir,'task.json'), {status:'succeeded', argv:['echo',String(seconds)], cwd:fs.realpathSync(h.dir),
        started:100*i, ended:100*i+seconds, progress_script:null, worker_pid:process.pid, worker_start:'finished'});
    }
  }
  assert.equal(await h.cli('start', '--auto', '--', 'echo', '9'), '9');
  assert.deepEqual(h.calls(), []);
  const id = await h.cli('start', '--auto', '--', 'echo', '10');
  assert.match(id, /^[a-f0-9]{12}$/);
  assert.equal((await h.ended(id)).code, 0);
  await until(() => h.calls().length === 1);
  const alert = await h.cli('start', '--auto', '--alert-on', 'stop', 'ERROR', '--', 'echo', 'ERROR');
  assert.match(alert, /^[a-f0-9]{12}$/);
  await until(() => h.calls().length === 3);
  const texts = h.calls().slice(1).map(call => call[call.indexOf('--message') + 1]);
  assert.ok(texts[0].startsWith('[BackSoon ' + alert + ']'));
  assert.ok(texts[1].startsWith('[BackSoon ' + alert + ' done]'));
});
