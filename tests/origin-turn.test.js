import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { entry, optional } from '../src/store.js';
import { exec, sandbox, until } from './helpers.js';
import { setup } from '../src/setup.js';
import { offerNotice } from '../src/receiver.js';

async function desktopTurn(t) {
  const h = sandbox(t);
  const chat = randomUUID(), turn = randomUUID();
  const dir = path.join(h.dir, 'backsoon-receivers', chat);
  await setup({ userHome: h.dir, codexHome: h.dir, output: { write() {} } });
  delete h.env.BACKSOON_REMOTE;
  Object.assign(h.env, { CODEX_THREAD_ID: chat, CODEX_APP_TOOLS_PIPE_PATH: 'desktop' });
  // A separate Codex reader can identify Desktop's turn but cannot own it.
  // It reports the live turn as interrupted because Desktop holds the writer.
  h.write('codex', '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    if (process.argv[2] === 'app-server') {
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const q = JSON.parse(line);
        if (q.id == null) return;
        const completedAt = fs.existsSync(${JSON.stringify(path.join(h.dir,'turn-ended'))}) ? 100 : null;
        const result = q.method === 'initialize' ? {} : {data:[{id:${JSON.stringify(turn)},status:'interrupted',completedAt}]};
        fs.appendFileSync(${JSON.stringify(path.join(h.dir,'methods'))}, q.method+'\\n');
        console.log(JSON.stringify({id:q.id,result}));
      });
    } else if (process.argv.includes('--help')) console.log('--resume');
    else fs.appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2))+'\\n');
  `);
  function hook(event, id) {
    const r = spawnSync(entry, ['_hook'], {
      cwd: h.dir, env: h.env, encoding: 'utf8',
      input: JSON.stringify({ session_id: chat, turn_id: id, hook_event_name: event }),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout && JSON.parse(r.stdout);
  }
  return { h, chat, turn, dir, hook };
}

for (const readEarly of [true, false]) {
  test('Desktop without a daemon ' + (readEarly
    ? 'receives a batch alert before completion without queueing'
    : 'replaces an unread batch alert with the final result'), async t => {
    const { h, turn, dir, hook } = await desktopTurn(t);
    hook('UserPromptSubmit', turn);
    const { stdout, stderr } = await exec(entry, [
      'start', '--no-panel', '--auto', '--batch', '--name', 'private name', '--',
      'sh', '-c', 'while [ ! -f release ]; do sleep .05; done', ':::',
      'sh', '-c', 'echo private-output; exit 7',
    ], { cwd:h.dir, env:h.env, timeout:5000 });
    const id = stdout.trim();
    assert.match(id, /^[a-f0-9]{12}$/);
    assert.doesNotMatch(stderr, /unreachable/);
    const ticket = () => optional(path.join(dir, id + '.json'));
    const completed = () => optional(path.join(dir, 'completions.json'))?.[id];
    await until(() => ticket()?.status === 'running');
    assert.equal(ticket().failedIndex, 2);
    assert.doesNotMatch(JSON.stringify(ticket()), /private/);
    if (readEarly) {
      const text = hook('PostToolUse', turn).hookSpecificOutput.additionalContext;
      assert.ok(text.startsWith('[BackSoon ' + id + '] Command 2 failed.'));
      assert.doesNotMatch(text, /private|done\]/);
      await until(() => !ticket());
      assert.equal(completed(), undefined);
      assert.equal(h.state(id).status, 'running');
    }
    h.write('release', '');
    await until(() => ticket()?.status === 'failed');
    const text = hook('Stop', turn).reason;
    assert.ok(text.startsWith('[BackSoon ' + id + ' done] failed'));
    assert.match(text, /2 commands, 1 succeeded, 1 failed/);
    assert.doesNotMatch(text, /still running|private/);
    await until(() => completed() === turn);
    assert.equal(hook('PostToolUse', turn), '');
    assert.deepEqual(h.calls(), []);
  });
}

test('Desktop folds unread output alerts into completion without copying the output', async t => {
  const { h, turn, dir, hook } = await desktopTurn(t);
  hook('UserPromptSubmit', turn);
  const id = await h.cli('start', '--no-panel', '--match', 'SECRET', '--alert-on', 'private', 'SECRET',
    '--', 'sh', '-c', 'echo SECRET; while [ ! -f release ]; do sleep .05; done');
  const ticket = () => optional(path.join(dir, id + '.json'));
  await until(() => ticket()?.status === 'running');
  h.write('release', '');
  await until(() => ticket()?.status === 'succeeded');
  const text = hook('PostToolUse', turn).hookSpecificOutput.additionalContext;
  assert.ok(text.includes('[BackSoon ' + id + ' done] succeeded'));
  assert.ok(text.includes('backsoon show ' + id));
  assert.ok(text.includes('backsoon logs ' + id));
  assert.doesNotMatch(text, /private|SECRET/);
  await until(() => !ticket());
  assert.deepEqual(h.calls(), []);
});

test('a Desktop turn started without a user prompt receives a fast completion at its next tool hook', async t => {
  const { h, turn, dir, hook } = await desktopTurn(t);
  const id = await h.cli('start', '--no-panel', '--', 'echo', 'finished');
  assert.equal((await h.ended(id)).code, 0);
  const ticket = path.join(dir, id + '.json');
  await until(() => fs.existsSync(ticket) || h.calls().length);
  assert.ok(fs.existsSync(ticket), 'completion went straight to the desktop queue');
  assert.equal(hook('PostToolUse', randomUUID()), '');
  assert.match(hook('PostToolUse', turn).hookSpecificOutput.additionalContext, new RegExp(id));
  assert.equal(hook('PostToolUse', turn), '');
  const notice = await until(async () => JSON.parse(await h.cli('show', id)).notice);
  assert.equal(notice.state, 'received');
  assert.equal(notice.turnId, turn);
  assert.deepEqual(h.calls(), []);
  assert.deepEqual(fs.readFileSync(path.join(h.dir,'methods'),'utf8').trim().split('\n'),
    ['initialize','thread/turns/list']);
});

test('when no matching hook runs, Desktop queues the completion once and a late hook does not repeat it', async t => {
  const { h, turn, hook } = await desktopTurn(t);
  const id = await h.cli('start', '--no-panel', '--', 'true');
  await until(() => h.calls().length > 0);
  assert.equal(hook('PostToolUse', turn), '');
  const notice = await until(async () => {
    const n = JSON.parse(await h.cli('show', id)).notice;
    return n?.resumed === false && n;
  });
  assert.equal(notice.state, 'queued');
  assert.equal(notice.turnId, undefined);
  assert.equal(h.calls().length, 1);
  await assert.rejects(h.cli('retry-notice', id), /no confirmed unsent/);
});

test('a confirmed Desktop turn keeps its completion across several timeouts and releases it once the turn ends', async t => {
  const {h, chat, turn, hook} = await desktopTurn(t);
  const keys = ['CODEX_HOME', 'CODEX_APP_TOOLS_PIPE_PATH'];
  for (const key of keys) {
    const original = process.env[key];
    process.env[key] = h.env[key];
    t.after(() => { if (original == null) delete process.env[key]; else process.env[key] = original; });
  }
  const task = {id:'123456abcdef', notify_thread:chat, status:'succeeded', code:0, codex:path.join(h.dir,'codex')};
  hook('UserPromptSubmit', turn);
  const receipt = offerNotice(task, {timeout:120});
  const methods = path.join(h.dir, 'methods');
  await until(() => fs.existsSync(methods) && fs.readFileSync(methods, 'utf8').split('thread/turns/list').length > 2);
  assert.match(hook('PostToolUse', turn).hookSpecificOutput.additionalContext, /123456abcdef/);
  assert.deepEqual(await receipt, {state:'received', turnId:turn});
  assert.equal(hook('PostToolUse', turn), '');

  h.write('turn-ended', '');
  assert.deepEqual(await offerNotice({...task, id:'abcdef123456'}, {timeout:120}), {state:'fallback'});
  assert.equal(hook('PostToolUse', turn), '');
});

test('a new user turn cannot take a pending result addressed to an earlier turn', async t => {
  const { h, turn, dir, hook } = await desktopTurn(t);
  const id = await h.cli('start', '--no-panel', '--', 'true');
  await until(() => fs.existsSync(path.join(dir, id + '.json')));
  assert.equal(hook('UserPromptSubmit', randomUUID()), '');
  assert.equal(hook('Stop', turn), '');
  await until(() => h.calls().length > 0);
  assert.equal(h.calls().length, 1);
});
