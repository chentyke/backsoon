import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { entry, optional, read } from '../../src/store.js';
import { exec, until } from '../helpers.js';
import { desktop } from './desktop.js';

const scenarios = [
  ['failure queued after a new prompt', {}],
  ['failure sent directly after a new prompt', { direct: true }],
  ['success queued after a new prompt', { success: true }],
  ['failure during the sleep check', { racing: true }],
  ['failure two turns after launch', { waitTurn: 3 }],
  ['queued failure in an automatic follow-up', { automatic: true }],
  ['direct failure in an automatic follow-up', { automatic: true, direct: true }],
  ['direct failure during an automatic sleep check', { automatic: true, direct: true, racing: true }],
  ['short timer in the next turn', { short: true }],
  ['failure in the launch turn', { waitTurn: 1 }],
];

for (const [name, scenario] of scenarios) {
  test(name, { timeout: 60_000 }, async t => {
    const { direct, automatic, racing, success, short, waitTurn = 2 } = scenario;
    const turns = [], timers = [], deliveries = [];
    const finished = Array.from({ length: waitTurn }, () => Promise.withResolvers());
    const received = Promise.withResolvers();
    let chat, job, blocked = false, handoff = false, asked = false, releaseTimer;
    t.after(() => clearTimeout(releaseTimer));

    // The task ends on a signal, never after a guess at how long a turn takes.
    // A second launch would append another line, even if only one notice arrived.
    const worker = `
      const fs = require('node:fs');
      fs.appendFileSync('runs', 'once\\n');
      const release = () => { if (fs.existsSync('release')) process.exit(${success ? 0 : 1}); };
      fs.watch('.', release);
      release();
      setTimeout(() => process.exit(99), 30000);
    `;
    const release = () => fs.writeFileSync(path.join(cwd, 'release'), '');

    async function answer(body, number) {
      if (number === 1) {
        assert.ok(JSON.stringify(body).includes('duration_ms'), 'CLI did not offer the sleep tool in ' + Object.keys(body));
        const run = await exec(entry, ['start', '--no-panel', '--', process.execPath, '-e', worker], {
          cwd, env: { ...env, CODEX_THREAD_ID: chat, CODEX_APP_TOOLS_PIPE_PATH: 'local-test' },
          timeout: 10000,
        });
        job = run.stdout.trim();
        assert.match(job, /^[a-f0-9]{12}$/);
      }
      const input = JSON.stringify(body.input);
      const markers = input.split('[BackSoon ' + job + ' done]').length - 1;
      if (markers) {
        assert.equal(markers, 1, 'Duplicate notices in one model input');
        assert.match(input, success ? /(?:completed|succeeded), exit code 0/i : /failed, exit code 1/i);
        deliveries.push(turns.at(-1));
      }
      if (input.includes('[BackSoon ' + job + ']') && input.includes('final reply')) handoff = true;
      if (!asked && turns.length === waitTurn) {
        asked = true;
        return short ? 200 : 1_190_000;
      }
    }

    function event(method, params) {
      if (method === 'turn/started') turns.push(params.turn.id);
      if (method === 'hook/started' && params.run.eventName === 'preToolUse' && racing) {
        // Allow the hook to enter its 750 ms wait before finishing the task.
        releaseTimer = setTimeout(release, 250);
      }
      if (method === 'hook/completed' && params.run.eventName === 'preToolUse')
        blocked = params.run.status === 'blocked';
      if (method === 'item/started' && params.item.type === 'sleep') {
        const ms = params.item.durationMs;
        assert.ok(ms <= 750, 'Unexpected long sleep of ' + ms + ' ms');
        timers.push(ms);
      }
      if (method === 'turn/completed') {
        assert.equal(params.turn.status, 'completed');
        finished[turns.length - 1]?.resolve();
        if (deliveries.includes(params.turn.id)) received.resolve();
      }
    }

    const { call, guard, env, cwd } = await desktop(t, { direct, answer, event });
    const result = await call('thread/start', {
      cwd, model: 'gpt-6.3-astra', modelProvider: 'local_test', sandbox: 'read-only',
      approvalPolicy: 'never', baseInstructions: 'Test a timer.',
      ...(automatic ? { threadSource: 'agent_created_thread' } : {}),
    });
    chat = result.thread.id;
    for (let i = 0; i < waitTurn; i++) {
      const prompt = automatic
        ? { input: [], toolOutput: { name: 'local_test', namespace: null, output: 'Test.', retain: true },
            turnTrigger: 'agent_created_thread' }
        : { input: [{ type: 'text', text: i === 0 ? 'Render' : 'Check the render' }] };
      await call('turn/start', { threadId: chat, ...prompt });
      await guard(finished[i].promise);
    }
    assert.equal(asked, true);
    assert.deepEqual(timers, short ? [200] : racing ? [1] : []);
    assert.equal(blocked, !short && !racing);
    assert.equal(handoff, !short && !racing);
    if (!racing) release();

    // No extra prompt is sent. A queue acknowledgement alone cannot pass.
    await guard(received.promise);
    const folder = path.join(env.BACKSOON_HOME, job);
    const notice = await guard(until(() => {
      const record = optional(path.join(folder, 'notice.json'));
      return record?.turnId && record;
    }, 'Missing confirmation from the receiving turn'));
    const task = read(path.join(folder, 'task.json'));
    assert.equal(task.origin_turn, turns[0]);
    assert.equal(task.status, success ? 'succeeded' : 'failed');
    assert.equal(task.code, success ? 0 : 1);
    assert.equal(fs.readFileSync(path.join(cwd, 'runs'), 'utf8'), 'once\n');
    assert.equal(notice.issues, 0);
    assert.equal(notice.state, racing ? (direct ? 'steered' : 'received') : 'resumed');
    assert.equal(turns.length, waitTurn + Number(!racing));
    assert.deepEqual(deliveries, [turns.at(-1)]);
    assert.equal(notice.turnId, deliveries[0]);
    assert.equal((await call('thread/queue/list', { threadId: chat })).data.length, 0);
    assert.equal((await call('thread/read', { threadId: chat })).thread.status.type, 'idle');
  });
}
