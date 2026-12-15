import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { entry, identity, optional } from '../src/store.js';
import { exec, sandbox, until } from './helpers.js';
import { setup } from '../src/setup.js';
import { offerNotice, receive, trackWorker } from '../src/receiver.js';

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
  function hook(event, id, extra = {}) {
    const r = spawnSync(entry, ['_hook'], {
      cwd: h.dir, env: h.env, encoding: 'utf8',
      input: JSON.stringify({ session_id: chat, turn_id: id, hook_event_name: event, ...extra }),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout && JSON.parse(r.stdout);
  }
  return { h, chat, turn, dir, hook };
}

const rest = { tool_name:'clocksleep', tool_input:{duration_ms:1_190_000} };

test('a 19m50s native sleep yields to a failure in flight and the next tool gets it once', async t => {
  const { h, turn, hook, dir } = await desktopTurn(t);
  hook('UserPromptSubmit', turn);
  const id = await h.cli('start','--no-panel','--','sh','-c','sleep .35; echo sensitive; exit 7');
  const pre = hook('PreToolUse', turn, rest);
  assert.equal(pre.hookSpecificOutput.updatedInput.duration_ms, 1);
  const result = hook('PostToolUse', turn, rest).hookSpecificOutput.additionalContext;
  assert.ok(result.includes('[BackSoon ' + id + ' done] failed, exit code 7'));
  assert.doesNotMatch(result, /sensitive/);
  assert.equal(hook('Stop', turn), '');
  await until(() => optional(path.join(dir,'completions.json'))?.[id] === turn);
  assert.deepEqual(h.calls(), []);
});

test('a long job hands off instead of blocking input, unrelated sleeps remain unchanged', async t => {
  const { h, turn, hook, dir } = await desktopTurn(t);
  hook('UserPromptSubmit', turn);
  assert.equal(hook('PreToolUse', turn, rest), '');
  const id = await h.cli('start','--no-panel','--','sh','-c','while [ ! -f released ]; do sleep .05; done');
  assert.equal(hook('PreToolUse', randomUUID(), rest), '');
  assert.equal(hook('PreToolUse', turn, {...rest,tool_name:'Bash'}), '');
  const answer = hook('PreToolUse', turn, rest).hookSpecificOutput;
  assert.equal(answer.permissionDecision,'deny');
  assert.ok(answer.permissionDecisionReason.includes(id));
  assert.match(answer.permissionDecisionReason,/final reply/);
  h.write('released','');
  await until(() => optional(path.join(dir,id+'.json'))?.state === 'pending');
  assert.equal(hook('PreToolUse', turn, rest).hookSpecificOutput.updatedInput.duration_ms,1);
  assert.match(hook('Stop', turn).reason, new RegExp(id+' done'));
  await until(() => !fs.existsSync(path.join(dir,id+'.running')));
  assert.equal(hook('PreToolUse', turn, rest), '');
  assert.deepEqual(h.calls(), []);
});

test('a later turn in the same chat avoids a long sleep and receives the failure exactly once', async t => {
  const { h, turn, hook, dir } = await desktopTurn(t);
  const next = randomUUID(), other = randomUUID();
  hook('UserPromptSubmit', turn);
  const id = await h.cli('start', '--no-panel', '--', 'sh', '-c',
    'while [ ! -f release ]; do sleep .05; done; exit 1');
  assert.equal(hook('Stop', turn), '');
  hook('UserPromptSubmit', next);
  hook('UserPromptSubmit', next, { session_id: other });
  assert.equal(hook('PreToolUse', next, { ...rest, session_id: other }), '');
  assert.equal(hook('PreToolUse', turn, rest), '');
  const pre = hook('PreToolUse', next, rest);
  h.write('release', '');
  const ticket = await until(() => optional(path.join(dir, id + '.json')));
  assert.equal(ticket.expectedTurn, next);
  assert.equal(hook('PostToolUse', turn, rest), '');
  const result = hook('PostToolUse', next, rest).hookSpecificOutput.additionalContext;
  assert.ok(result.startsWith('[BackSoon ' + id + ' done] failed, exit code 1'));
  assert.equal(hook('Stop', next), '');
  await until(() => !fs.existsSync(path.join(dir, id + '.running')));
  const notice = JSON.parse(await h.cli('show', id)).notice;
  assert.equal(notice.state, 'received');
  assert.equal(notice.turnId, next);
  assert.deepEqual(h.calls(), []);
  assert.equal(pre.hookSpecificOutput?.permissionDecision, 'deny');
  assert.ok(pre.hookSpecificOutput.permissionDecisionReason.includes(id));
});

test('after an interrupt a later turn can still use short timers and hand off a long wait', async t => {
  const { h, turn, hook, dir } = await desktopTurn(t);
  const next = randomUUID();
  hook('UserPromptSubmit', turn);
  const id = await h.cli('start', '--no-panel', '--', 'sh', '-c', 'while [ ! -f release ]; do sleep .05; done');
  hook('Interrupt', turn);
  hook('UserPromptSubmit', next);
  const short = hook('PreToolUse', next, { ...rest, tool_input: { duration_ms: 750 } });
  const pre = hook('PreToolUse', next, rest);
  h.write('release', '');
  await until(() => optional(path.join(dir, id + '.json')));
  assert.ok(hook('Stop', next).reason.startsWith('[BackSoon ' + id + ' done] succeeded'));
  await until(() => !fs.existsSync(path.join(dir, id + '.running')));
  assert.equal(hook('PreToolUse', next, rest), '');
  assert.equal(short, '');
  assert.equal(pre.hookSpecificOutput?.permissionDecision, 'deny');
  assert.ok(pre.hookSpecificOutput.permissionDecisionReason.includes(id));
});

test('a reused process ID from an earlier turn cannot block a new sleep', async t => {
  const { hook, dir, turn } = await desktopTurn(t);
  hook('UserPromptSubmit', turn);
  const stale = path.join(dir, '123456789abc.running');
  fs.writeFileSync(stale, JSON.stringify({ turn: randomUUID(), pid: process.pid, started: 'old' }));
  assert.equal(hook('PreToolUse', turn, rest), '');
  assert.equal(fs.existsSync(stale), false);
});

test('a follow-up without a prompt avoids sleeping but cannot claim a notice for another turn', async t => {
  const { h, turn, hook, dir } = await desktopTurn(t);
  const next = randomUUID();
  hook('UserPromptSubmit', turn);
  const id = await h.cli('start', '--no-panel', '--', 'sh', '-c', 'while [ ! -f release ]; do sleep .05; done');
  hook('Stop', turn);
  assert.equal(hook('PreToolUse', turn, rest), '');
  const pre = hook('PreToolUse', next, rest);
  assert.equal(fs.existsSync(path.join(dir, 'turn.json')), false);
  const receiving = randomUUID();
  hook('UserPromptSubmit', receiving);
  h.write('release', '');
  await until(() => optional(path.join(dir, id + '.json')));
  assert.equal(hook('PostToolUse', next, rest), '');
  assert.ok(hook('Stop', receiving).reason.startsWith('[BackSoon ' + id + ' done] succeeded'));
  assert.equal(pre.hookSpecificOutput?.permissionDecision, 'deny');
  assert.ok(pre.hookSpecificOutput.permissionDecisionReason.includes(id));
});

test('a completion during the sleep check cannot restore the full timer in a promptless follow-up', async t => {
  const { h, chat, turn, hook } = await desktopTurn(t);
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => { if (old == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; });
  hook('UserPromptSubmit', turn);
  const finish = trackWorker({
    id: '123456abcdef', notify: 'steer', notify_thread: chat, origin_turn: turn,
    worker_pid: process.pid, worker_start: identity(process.pid),
  });
  hook('Stop', turn);
  let output;
  const check = receive({
    session_id: chat, turn_id: randomUUID(), hook_event_name: 'PreToolUse', ...rest,
  }, value => { output = value; });
  finish();
  await check;
  assert.equal(output?.hookSpecificOutput.updatedInput.duration_ms, 1);
});

test('a dropped acknowledgement cannot strand an already received result', async t => {
  const {h,chat,turn,hook,dir} = await desktopTurn(t);
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => { if (!original) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = original; });
  hook('UserPromptSubmit',turn);
  const id = '123456abcdef', file = path.join(dir,id+'.json');
  const receipt = offerNotice({id,notify_thread:chat,status:'succeeded',code:0}, {timeout:500});
  await until(() => optional(file));
  fs.writeFileSync(file, JSON.stringify({...optional(file),state:'received',turnId:turn}));
  assert.deepEqual(await receipt,{state:'received',turnId:turn});
});

test('direct delivery and a simultaneous tool return cannot both take a result', async t => {
  const {h,chat,turn,hook} = await desktopTurn(t);
  for (const key of ['CODEX_HOME','CODEX_APP_TOOLS_PIPE_PATH']) {
    const old = process.env[key];
    process.env[key] = h.env[key];
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  hook('UserPromptSubmit',turn);
  for (const first of ['hook','direct']) {
    const id = first === 'hook' ? 'abcdef123456' : '123456abcdef';
    const task = {id,notify_thread:chat,status:'failed',code:7,codex:path.join(h.dir,'codex')};
    let reserved, hookResult, wrongTurn;
    const receipt = await offerNotice(task, {timeout:60,tryDirect:async (text,reserve) => {
      wrongTurn = await reserve(randomUUID());
      if (first === 'hook') hookResult = hook('PostToolUse',turn);
      reserved = await reserve(turn);
      if (first === 'direct') hookResult = hook('PostToolUse',turn);
      return reserved ? {state:'steered',turnId:turn} : {state:'fallback'};
    }});
    assert.equal(wrongTurn,false);
    assert.equal(reserved,first === 'direct');
    assert.equal(Boolean(hookResult),first === 'hook');
    assert.equal(receipt.state,first === 'hook' ? 'received' : 'steered');
    assert.equal(receipt.turnId,turn);
    assert.equal(hook('PostToolUse',turn),'');
  }
});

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
