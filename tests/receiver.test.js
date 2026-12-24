import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { receive, offerNotice, completionTurns, recordCompletion } from '../src/receiver.js';
import { Watch } from '../src/chat.js';
import { msg } from '../src/locale.js';
import { setup } from '../src/setup.js';
import { sandbox, until } from './helpers.js';

test('a hook reports the failed or unverified work without calling a zero watcher exit a success', async t => {
  const h = sandbox(t);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  for (const status of ['failed', 'exited']) {
    const chat = randomUUID(), turn = randomUUID(), id = '123456abcdef';
    const folder = path.join(h.dir, 'backsoon-receivers', chat);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, id + '.delivery'), JSON.stringify({
      id, status, state: 'unsent', code: 0, latest: 'private text', workflow_conclusion: 'unexpected text',
    }));
    let notice;
    await receive({ session_id: chat, turn_id: turn, hook_event_name: 'UserPromptSubmit', prompt: 'New request' },
      data => { notice = data.hookSpecificOutput.additionalContext; });
    assert.ok(notice.includes('done] ' + status));
    assert.ok(notice.includes('backsoon show ' + id));
    assert.doesNotMatch(notice, /exit code 0|private text|unexpected text/);
  }
});

test('a newer prompt takes ownership, stale Stop cannot consume, and a result reaches only one hook', async t => {
  const h = sandbox(t);
  const profile = path.join(h.dir, 'profile');
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = profile;
  t.after(() => { if (old == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; });
  const chat = randomUUID(), first = randomUUID(), second = randomUUID();
  const messages = [];
  const run = (turn, event) => receive({session_id:chat,turn_id:turn,hook_event_name:event}, data=>messages.push(data));
  const task = {id:'123456789abc',notify_thread:chat,status:'succeeded',code:0,latest:'private output'};
  await run(first,'UserPromptSubmit');
  await run(second,'UserPromptSubmit');
  await run(first,'Stop');
  const receipt = offerNotice(task, {timeout:1500});
  const ticket = path.join(profile,'backsoon-receivers',chat,task.id+'.json');
  await until(()=>fs.existsSync(ticket));
  await run(first,'PostToolUse');
  assert.equal(messages.length,0);
  await run(second,'Stop');
  assert.deepEqual(await receipt,{state:'received',turnId:second});
  await run(second,'Stop');
  assert.deepEqual(messages,[{decision:'block',reason:'[BackSoon 123456789abc done] succeeded, exit code 0'}]);
  assert.deepEqual(await offerNotice(task),{state:'fallback'});
  await run(second,'UserPromptSubmit');
  assert.deepEqual(await offerNotice(task, {timeout:20}),{state:'fallback'});
  await run(second,'PostToolUse');
  assert.equal(messages.length,1);
});

test('setup keeps other hooks and never accepts hook trust on behalf of the user', async t=>{
  const h=sandbox(t), profile=path.join(h.dir,'profile');
  fs.mkdirSync(profile);
  const other={hooks:[{type:'command',command:'echo custom'}]};
  const file=path.join(profile,'hooks.json');
  fs.writeFileSync(file,JSON.stringify({hooks:{Stop:[other]},extra:12}));
  const opts={userHome:h.dir,codexHome:profile,output:{write(){}}};
  await setup(opts);
  const original=fs.readFileSync(file,'utf8');
  await setup(opts);
  assert.equal(fs.readFileSync(file,'utf8'),original);
  const config=JSON.parse(original);
  assert.equal(config.extra,12);
  assert.deepEqual(config.hooks.Stop[0],other);
  assert.equal(config.hooks.Stop.length,2);
  assert.equal(config.hooks.PreToolUse.length,1);
  assert.equal(config.hooks.PreToolUse[0].matcher,'^clocksleep$');
  assert.equal(fs.existsSync(path.join(profile,'config.toml')),false);
});

test('a closed hook output cannot silently claim a completion', async t => {
  const h = sandbox(t), chat = randomUUID(), turn = randomUUID();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const hook = (event, write) => receive({session_id:chat, turn_id:turn, hook_event_name:event},write);
  await hook('UserPromptSubmit');
  const id = '123456abcddd';
  const result = offerNotice({id,notify_thread:chat,status:'failed',code:7}, {timeout:2000});
  await until(() => fs.existsSync(path.join(h.dir,'backsoon-receivers',chat,id+'.json')));
  await assert.rejects(hook('PostToolUse', () => {
    throw Object.assign(Error('output closed'),{code:'EPIPE'});
  }), /output closed/);
  assert.deepEqual(await result,{state:'fallback'});
  assert.equal(completionTurns(chat)[id],undefined);
});

test('the real worker accepts a hook receipt and an interrupted turn queues its result once', async t => {
  const h = sandbox(t);
  const chat = randomUUID(), turn = randomUUID();
  h.env.CODEX_HOME = h.dir;
  h.env.CODEX_THREAD_ID = chat;
  delete h.env.BACKSOON_REMOTE;
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
  });
  for (const event of ['PostToolUse', 'Interrupt']) {
    const run = (name, write) => receive({session_id:chat, turn_id:turn, hook_event_name:name}, write);
    await run('UserPromptSubmit');
    const id = await h.cli('start', '--no-panel', '--', 'sh', '-c', 'echo "command output" >&2; exit 1');
    await until(() => fs.existsSync(path.join(h.dir, 'backsoon-receivers', chat, id + '.json')));
    const output = [];
    await run(event, value => output.push(value));
    const notice = await until(async () => JSON.parse(await h.cli('show', id)).notice);
    if (event === 'PostToolUse') {
      assert.equal(notice.state, 'received');
      assert.equal(notice.turnId, turn);
      assert.equal(completionTurns(chat)[id], turn);
      assert.equal(h.calls().length, 0);
      assert.equal(output[0].hookSpecificOutput.additionalContext, '[BackSoon ' + id + ' done] failed, exit code 1\nbacksoon logs ' + id);
    } else {
      assert.equal(notice.state, 'queued');
      assert.equal(h.calls().length, 1);
      assert.equal(output.length, 0);
    }
  }
});

test('two hook completions share a reply without requiring user messages, even when the receipt arrives late', async t => {
  const h = sandbox(t);
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => { if (old == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; });
  const chat = randomUUID(), turn = randomUUID(), other = randomUUID();
  const ids = ['aaaabbbbcccc', '111122223333'];
  let turns = [{ id:turn, status:'completed' }];
  const call = (method, params) => ({
    data: method === 'thread/turns/list' ? turns : [
      {item:{type:'agentMessage',phase:'final_answer',text:params.turnId === turn ? 'diagnosis' : 'unrelated'}},
    ],
  });
  const watches = ['*', ...ids].map(after_task => new Watch({ chat, after_task }));
  for (const watch of watches) assert.equal(await watch.check(call), null);
  turns.unshift({id:other, status:'completed'});
  await Promise.all(ids.map(id => recordCompletion(chat, id, turn)));
  for (const watch of watches) assert.equal((await watch.check(call))[1], 'diagnosis');
  assert.equal(await new Watch({chat:randomUUID(), after_task:ids[0]}).check(call), null);
  turns[1].status = 'inProgress';
  const later = new Watch({ chat, after_task:ids[0] });
  assert.equal(await later.check(call), null);
  turns[1].status = 'completed';
  assert.equal((await later.check(call))[1], 'diagnosis');
});

test('wait-chat follows a real hook receipt across projects with no notification text in history', async t => {
  const h = sandbox(t);
  const chat = randomUUID(), turn = randomUUID();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = h.dir;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  h.env.CODEX_THREAD_ID = chat;
  delete h.env.BACKSOON_REMOTE;
  const hook = (event, write) => receive({session_id:chat, turn_id:turn, hook_event_name:event}, write);
  await hook('UserPromptSubmit');
  const ids = await Promise.all([
    h.cli('start', '--', 'echo', 'first'),
    h.cli('start', '--batch', '--', 'echo', 'second', ':::', 'echo', 'third'),
  ]);
  const dir = path.join(h.dir,'backsoon-receivers',chat);
  await until(() => ids.every(id => fs.existsSync(path.join(dir, id + '.json'))));
  const delivered = [];
  await hook('PostToolUse', data => delivered.push(data.hookSpecificOutput.additionalContext));
  assert.equal(delivered.length, 1);
  for (const id of ids) assert.ok(delivered[0].includes('[BackSoon ' + id + ' done]'));
  assert.ok(delivered[0].includes(msg('batchSummary', { total:2, passed:2, failed:0 })));
  assert.doesNotMatch(delivered[0], /first|second|third/);
  await until(() => ids.every(id => completionTurns(chat)[id] === turn));
  assert.deepEqual(h.calls(), []);
  h.write('codex', '#!' + process.execPath + '\n' + `
    const turn = ${JSON.stringify(turn)};
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const q = JSON.parse(line);
      if (!q.id) return;
      let result = {};
      if (q.method === 'thread/read') result = {thread:{id:q.params.threadId}};
      if (q.method === 'thread/turns/list') result = {data:[{id:turn, status:'completed'}]};
      if (q.method === 'thread/items/list' && q.params.turnId === turn)
        result = {data:[{item:{type:'agentMessage',phase:'final_answer',text:'Both results reviewed'}}]};
      console.log(JSON.stringify({id:q.id, result}));
    });`);
  h.env.CODEX_THREAD_ID = randomUUID();
  h.env.BACKSOON_HOME = path.join(h.dir, '.backsoon');
  const wait = await h.cli('wait-chat', chat, '--after-task', ids[1], '--timeout', '5', '--notify', 'off');
  assert.equal((await h.ended(wait)).status, 'succeeded');
  assert.match(await h.cli('logs', wait), /Both results reviewed/);
});
