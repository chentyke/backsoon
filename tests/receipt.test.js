import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { entry, identity, optional } from '../src/store.js';
import { spawnSync } from 'node:child_process';
import { exec, sandbox, until } from './helpers.js';

function desktop(t) {
  const h = sandbox(t);
  const thread = randomUUID();
  // Keep the default Unix socket path within the macOS length limit.
  const profile = fs.mkdtempSync('/tmp/backsoon-desktop-');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const bundled = path.join(h.dir, 'desktop-cli');
  fs.writeFileSync(bundled, '#!' + process.execPath + '\n' + `
    if (process.argv[2] === 'queue') {
      require(${JSON.stringify(path.join(h.dir, 'codex'))});
    } else if (process.argv[2] === 'app-server') {
      const fs = require('node:fs');
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const q = JSON.parse(line);
        if (!q.id) return;
        if (q.params.threadId && q.params.threadId !== process.env.CODEX_THREAD_ID) process.exit(3);
        let result = {};
        if (q.method === 'thread/read') result = {thread:{id:q.params.threadId}};
        if (q.method === 'thread/turns/list') {
          const turns = JSON.parse(fs.readFileSync('turns.json','utf8'));
          if (turns.error) {
            console.log(JSON.stringify({id:q.id,error:turns.error}));
            return;
          }
          fs.writeFileSync('read-receipt', turns[0]?.id ?? '');
          result = {data:turns};
        }
        if (q.method === 'thread/items/list') {
          fs.appendFileSync('item-requests', JSON.stringify(q.params)+'\\n');
          const pages = JSON.parse(fs.readFileSync('items.json','utf8'));
          result = pages[q.params.cursor ?? 'first'];
        }
        console.log(JSON.stringify({id:q.id,result}));
      });
    } else process.exit(2);
  `, {mode:0o700});
  h.write('turns.json', '[]');
  delete h.env.BACKSOON_REMOTE;
  Object.assign(h.env, { CODEX_HOME:profile, CODEX_THREAD_ID:thread, CODEX_APP_TOOLS_PIPE_PATH:'desktop',
    CODEX_APP_RUNTIME_CLI_PATH:bundled, BACKSOON_PICKUP_WAIT:'20' });
  const hook = (turn, prompt) => {
    const result = spawnSync(entry, ['_hook'], {cwd:h.dir,env:h.env,encoding:'utf8',
      input:JSON.stringify({session_id:thread,turn_id:turn,hook_event_name:'UserPromptSubmit',prompt})});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout && JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  };
  return { h, thread, profile, hook };
}

test('after a temporary connection failure the queue accepts the result without rerunning the job', async t => {
  const {h} = desktop(t);
  h.env.QUEUE_REPLY = 'Error: failed to connect to local app server';
  h.env.QUEUE_CODE = '1';
  h.env.BACKSOON_PICKUP_WAIT = '0';
  h.env.QUEUE_FAIL_ONCE = '1';
  const id = await h.cli('start','--no-panel','--','sh','-c','echo once >> runs; exit 1');
  const file = path.join(h.env.BACKSOON_HOME,id,'notice.json');
  await until(() => optional(file)?.resumed === false);
  assert.equal(optional(file).state,'queued');
  assert.equal(h.calls().length,2);
  assert.deepEqual(h.calls()[0],h.calls()[1]);
  assert.equal(fs.readFileSync(path.join(h.dir,'runs'),'utf8'),'once\n');
});

test('a definitely unsent completion survives the worker and only the original chat can receive it once', async t => {
  const {h,hook,thread,profile} = desktop(t);
  h.env.QUEUE_REPLY = 'Error: failed to connect to local app server';
  h.env.QUEUE_CODE = '1';
  const id = await h.cli('start','--no-panel','--','sh','-c','echo private-output; exit 9');
  const file = path.join(h.env.BACKSOON_HOME,id,'notice.json');
  await until(() => optional(file)?.state === 'failed');
  assert.equal(h.calls().length,3);
  const deferred = path.join(profile,'backsoon-receivers',thread,id+'.delivery');
  assert.equal(optional(deferred).state,'unsent');
  assert.doesNotMatch(fs.readFileSync(deferred,'utf8'),/private-output/);
  const turn = randomUUID();
  assert.match(hook(turn, 'continue'), new RegExp(id+' done\\] failed, exit code 9'));
  assert.equal(hook(randomUUID(), 'continue'), '');
  const {notice} = JSON.parse(await h.cli('show',id));
  assert.equal(notice.state,'received');
  assert.equal(notice.turnId,turn);
  await assert.rejects(h.cli('retry-notice',id),/no confirmed unsent/);
  assert.equal(h.calls().length,3);
  assert.equal(optional(deferred),null);
});

test('a late queued prompt confirms the original result after the pickup deadline without a second copy', async t => {
  const {h,hook} = desktop(t);
  h.env.BACKSOON_PICKUP_WAIT = '0';
  const id = await h.cli('start','--no-panel','--','true');
  const file = path.join(h.env.BACKSOON_HOME,id,'notice.json');
  await until(() => optional(file)?.resumed === false);
  assert.equal(hook(randomUUID(),'unrelated prompt'), '');
  assert.equal(JSON.parse(await h.cli('show',id)).notice.state,'queued');
  const turn = randomUUID();
  assert.equal(hook(turn, h.calls()[0].at(-1)), '');
  assert.equal(JSON.parse(await h.cli('show',id)).notice.turnId,turn);
  assert.equal(h.calls().length,1);
});

test('a local disconnect after sending reconciles with the recorded turn without retry or queue', async t => {
  const {h,profile} = desktop(t);
  const sockets = path.join(profile,'app-server-control');
  fs.mkdirSync(sockets);
  const server = http.createServer(), ws = new WebSocketServer({server});
  server.listen(path.join(sockets,'app-server-control.sock'));
  await once(server,'listening');
  t.after(() => { ws.close(); server.close(); });
  let sends = 0;
  ws.on('connection', client => client.on('message', raw => {
    const q = JSON.parse(raw);
    if (q.id == null) return;
    if (q.method === 'turn/start') {
      sends++;
      h.write('turns.json', JSON.stringify([{id:'delivered',items:[{type:'userMessage',content:q.params.input}]}]));
      client.terminate();
      return;
    }
    const result = q.method === 'thread/read' ? {thread:{status:{type:'idle'}}} : {};
    client.send(JSON.stringify({id:q.id,result}));
  }));
  const id = await h.cli('start','--no-panel','--','false');
  const file = path.join(h.env.BACKSOON_HOME,id,'notice.json');
  await until(() => optional(file)?.state === 'received');
  assert.equal(optional(file).turnId,'delivered');
  assert.equal(sends,1);
  assert.deepEqual(h.calls(),[]);
});

test('a lost steer acknowledgement checks the original turn and message, even outside the summary', async t => {
  const {h,profile,thread} = desktop(t);
  h.env.BACKSOON_PICKUP_WAIT = '0';
  const sockets = path.join(profile,'app-server-control');
  fs.mkdirSync(sockets);
  const server = http.createServer(), ws = new WebSocketServer({server});
  server.listen(path.join(sockets,'app-server-control.sock'));
  await once(server,'listening');
  t.after(() => { ws.close(); server.close(); });
  const turnId = randomUUID();
  let sends = 0, recorded;
  ws.on('connection', client => client.on('message', raw => {
    const {id,method,params} = JSON.parse(raw);
    if (id == null) return;
    if (method === 'turn/steer') {
      sends++;
      assert.equal(params.expectedTurnId,turnId);
      const item = {type:'userMessage',content:params.input,clientId:params.clientUserMessageId};
      const other = {...item,clientId:randomUUID()};
      // A copied prompt in a later turn must never confirm this delivery.
      h.write('turns.json',JSON.stringify([{id:'later',items:[other]},{id:turnId,items:[]}]));
      h.write('items.json',JSON.stringify({
        first:{data:[{item:other}],nextCursor:'earlier'},
        earlier:{data:recorded ? [{item}] : []},
      }));
      client.terminate();
      return;
    }
    const result = method === 'thread/read' ? {thread:{status:{type:'active'}}} :
      method === 'thread/turns/list' ? {data:[{id:turnId,status:'inProgress'}]} : {};
    client.send(JSON.stringify({id,result}));
  }));
  for (recorded of [true,false]) {
    const id = await h.cli('start','--no-panel','--','true');
    const file = path.join(h.env.BACKSOON_HOME,id,'notice.json');
    const task = await h.ended(id);
    await until(() => identity(task.worker_pid) !== task.worker_start);
    const notice = optional(file);
    assert.equal(notice.turnId,recorded ? turnId : undefined);
    assert.equal(notice.state,recorded ? 'received' : 'unknown');
    assert.equal(notice.retryMessage,undefined);
    assert.doesNotMatch(JSON.stringify(notice),/clientId|expectedTurnId/);
  }
  const requests = fs.readFileSync(path.join(h.dir,'item-requests'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests.map(q => q.cursor),[undefined,'earlier',undefined,'earlier']);
  assert.ok(requests.every(q => q.threadId === thread && q.turnId === turnId && q.deferOutput));
  assert.equal(sends,2);
  assert.deepEqual(h.calls(),[]);
});

test('a reconnected idle service starts only the exact first queued result, never a new message', async t => {
  const {h,thread,profile} = desktop(t);
  h.env.BACKSOON_PICKUP_WAIT = '0';
  const sockets = path.join(profile,'app-server-control');
  fs.mkdirSync(sockets);
  const server = http.createServer(), ws = new WebSocketServer({server});
  server.listen(path.join(sockets,'app-server-control.sock'));
  await once(server,'listening');
  t.after(() => { ws.close(); server.close(); });
  let ahead, count = 0;
  const starts = [];
  ws.on('connection', client => client.on('message', raw => {
    const {id,method,params} = JSON.parse(raw);
    if (id == null) return;
    let result = {};
    if (method === 'thread/read') {
      result = {thread:{status:{type:h.calls().length > count ? 'idle' : 'notLoaded'}}};
    } else if (method === 'thread/queue/list') {
      const text = ahead ? 'previous user input' : h.calls().at(-1).at(-1);
      result = {data:[{id:'original',input:[{type:'text',text}]}]};
    } else if (method === 'thread/queue/start') {
      starts.push(params);
      result = {turn:{id:'queue-pickup'}};
    } else assert.equal(method,'initialize');
    client.send(JSON.stringify({id,result}));
  }));
  for (ahead of [true,false]) {
    count = h.calls().length;
    const id = await h.cli('start','--no-panel','--','true');
    const file = path.join(h.env.BACKSOON_HOME,id,'notice.json');
    await until(() => optional(file)?.resumed === false || optional(file)?.turnId);
    assert.equal(h.calls().length,count+1);
    assert.equal(starts.length, ahead ? 0 : 1);
    assert.equal(optional(file).state, ahead ? 'queued' : 'resumed');
  }
  assert.deepEqual(starts,[{threadId:thread,queuedSubmissionId:'original'}]);
});

test('an idle Desktop chat receives the completion through its queue without a control socket', async t => {
  const {h, thread} = desktop(t);
  const run = await exec(entry, ['start', '--no-panel', '--', 'sh', '-c', 'echo "Error: wrong total" >&2; exit 1'],
    {cwd:h.dir, env:h.env});
  const id = run.stdout.trim();
  assert.match(run.stderr, /final reply/);
  assert.match(run.stderr, /direct resume service is unreachable/);
  await until(() => fs.existsSync(path.join(h.dir, 'read-receipt')));
  const text = h.calls()[0].at(-1);
  assert.match(text, /Error: wrong total/);
  const recorded = () => JSON.parse(fs.readFileSync(path.join(h.env.BACKSOON_HOME, id, 'notice.json')));
  h.write('turns.json', JSON.stringify([{id:'wrong-turn',items:[
    {type:'agentMessage',text}, {type:'userMessage',content:[{type:'text',text:'[BackSoon different done]'}]},
  ]}]));
  await until(() => fs.readFileSync(path.join(h.dir, 'read-receipt'), 'utf8') === 'wrong-turn');
  assert.equal(recorded().state, 'queued');
  await assert.rejects(h.cli('retry-notice', id), /no confirmed unsent/);
  h.write('turns.json', JSON.stringify([{id:'desktop-turn',items:[{type:'userMessage',content:[{type:'text',text}]}]}]));
  await until(() => recorded().state === 'resumed');
  assert.equal(recorded().turnId, 'desktop-turn');
  assert.equal(recorded().issues, 0);
  assert.deepEqual(h.calls(), [['queue','--thread',thread,'--message',text]]);
});

test('a Desktop completion never asks a separate service to resume its chat', async t => {
  const {h, thread, profile} = desktop(t);
  h.env.BACKSOON_PICKUP_WAIT = '3';
  const sockets = path.join(profile, 'app-server-control');
  fs.mkdirSync(sockets);
  const server = http.createServer(), ws = new WebSocketServer({server});
  server.listen(path.join(sockets, 'app-server-control.sock'));
  await once(server, 'listening');
  t.after(() => { ws.close(); server.close(); });
  const methods = [];
  ws.on('connection', socket => socket.on('message', raw => {
    const q = JSON.parse(raw);
    if (!q.id) return;
    methods.push(q.method);
    socket.send(JSON.stringify({id:q.id,result:q.method === 'thread/read' ? {thread:{status:{type:'notLoaded'}}} : {}}));
  }));
  h.env.QUEUE_HELP = '      --remote <ADDR>';
  const run = await exec(entry, ['start', '--no-panel', '--', 'false'], { cwd: h.dir, env: h.env });
  assert.doesNotMatch(run.stderr, /has no queue --resume/);
  assert.match(run.stderr, /final reply/);
  const id = run.stdout.trim();
  const final = await until(async () => {
    const {notice} = JSON.parse(await h.cli('show',id));
    return notice?.resumed === false && notice;
  });
  assert.equal(final.state, 'queued');
  assert.equal(final.issues, 1);
  assert.deepEqual(methods.filter(m => !['initialize', 'thread/read'].includes(m)), []);
  assert.deepEqual(h.calls().map(call => call.slice(0, 3)), [['queue', '--thread', thread]]);
});

test('an unreadable chat keeps its accepted completion queued and ineligible for resend', async t => {
  const {h} = desktop(t);
  h.write('turns.json', JSON.stringify({error:{code:-32601,message:'method not available'}}));
  const id = await h.cli('start', '--notify', 'resume', '--no-panel', '--', 'false');
  const notice = await until(async () => {
    const {notice} = JSON.parse(await h.cli('show', id));
    return notice?.resumed === false && notice;
  });
  assert.equal(notice.state, 'queued');
  assert.equal(notice.turnId, undefined);
  assert.equal(notice.issues, 1);
  await assert.rejects(h.cli('retry-notice', id), /no confirmed unsent/);
  assert.equal(h.calls().length, 1);
});

test('a combined Desktop message confirms the right task and records the receiving turn', async t => {
  const {h, thread, profile} = desktop(t);
  const run = await exec(entry, ['start', '--no-panel', '--', 'sh', '-c', 'echo "Error: wrong total" >&2; exit 1'],
    {cwd:h.dir, env:h.env});
  const id = run.stdout.trim();
  assert.match(run.stderr, /final reply/);
  assert.match(run.stderr, /direct resume service is unreachable/);
  await until(() => fs.existsSync(path.join(h.dir, 'read-receipt')));
  const text = h.calls()[0].at(-1);
  assert.match(text, /Error: wrong total/);
  const recorded = () => JSON.parse(fs.readFileSync(path.join(h.env.BACKSOON_HOME, id, 'notice.json')));
  h.write('turns.json', JSON.stringify([{id:'wrong-turn',items:[
    {type:'agentMessage',text}, {type:'userMessage',content:[{type:'text',text:'[BackSoon different done]'}]},
  ]}]));
  await until(() => fs.readFileSync(path.join(h.dir, 'read-receipt'), 'utf8') === 'wrong-turn');
  assert.equal(recorded().state, 'queued');
  await assert.rejects(h.cli('retry-notice', id), /no confirmed unsent/);
  const combined = '[BackSoon 0123456789ab done] succeeded\n' + text;
  h.write('turns.json', JSON.stringify([{id:'desktop-turn',items:[{type:'userMessage',content:[{type:'text',text:combined}]}]}]));
  await until(() => recorded().state === 'resumed');
  assert.equal(recorded().turnId, 'desktop-turn');
  const index = path.join(profile, 'backsoon-receivers', thread, 'completions.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(index)), {[id]:'desktop-turn'});
  assert.equal(recorded().issues, 0);
  assert.deepEqual(h.calls(), [['queue','--thread',thread,'--message',text]]);
});
