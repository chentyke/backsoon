import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, until } from './helpers.js';
import { identity } from '../src/store.js';

const messages = h => h.calls().map(args => args[args.indexOf('--message') + 1]);

test('a batch streams long lines without waiting for a newline or command exit', async t => {
  const h = sandbox(t);
  const id = await h.cli('start', '--batch', '--no-panel', '--notify', 'off', '--',
    process.execPath, '-e', "process.stdout.write('x'.repeat(65536)); setInterval(()=>{},1000)",
    ':::', 'true');
  await until(() => h.state(id).latest.includes('xxxx'));
  assert.match(await h.cli('logs', id), /^\[1\] x+/);
  await h.cli('stop', id);
  await h.ended(id);
});

test('ten parallel commands report their progress and send one completion', async t => {
  const h = sandbox(t);
  const argv = [];
  for (let i = 1; i <= 10; i++) {
    if (i > 1) argv.push(':::');
    argv.push('sh', '-c', 'echo "$1" >> starts; while [ ! -f go ]; do sleep .25; done; echo "$1"', 'sh', 'job ' + i);
  }
  const id = await h.cli('start', '--batch', '--name', 'Checks', '--', ...argv);
  await until(() => fs.existsSync(path.join(h.dir, 'starts')) &&
    fs.readFileSync(path.join(h.dir, 'starts'), 'utf8').trim().split('\n').length === 10);
  await until(() => h.state(id).activities?.length === 10);
  assert.deepEqual(messages(h), []);
  h.write('go', '');
  const task = await h.ended(id);
  assert.equal(task.status, 'succeeded');
  assert.deepEqual(task.batchResult, {total:10, passed:10, failed:0});
  assert.ok(task.activities.every(a => a.state === 'succeeded' && a.code === 0));
  const log = await h.cli('logs', id);
  for (let i = 1; i <= 10; i++) assert.ok(log.split('\n').includes('[' + i + '] job ' + i));
  await until(() => h.calls().length);
  assert.equal(messages(h).length, 1);
  assert.ok(messages(h)[0].startsWith('[BackSoon ' + id + ' done] Checks'));
  assert.match(messages(h)[0], /10 commands, 10 succeeded, 0 failed/);
});

test('a batch alerts on the first failure while other commands keep running, then reports every result', async t => {
  const h = sandbox(t);
  const id = await h.cli('start', '--batch', '--', 'sh', '-c', 'echo "error" >&2; exit 7',
    ':::', 'missing-test-executable', ':::', 'sh', '-c', 'while [ ! -f go ]; do sleep .05; done; echo finished');
  await until(() => h.calls().length && h.state(id).activities?.filter(a => a.state === 'failed').length === 2);
  assert.equal(messages(h).length, 1);
  assert.ok(messages(h)[0].startsWith('[BackSoon ' + id + ']'));
  assert.match(messages(h)[0], /still running/);
  const partial = JSON.parse(await h.cli('show', id));
  assert.equal(partial.status, 'running');
  assert.equal(Math.round(partial.percent), 67);
  h.write('go', '');
  const task = await h.ended(id);
  assert.equal(task.status, 'failed');
  assert.deepEqual(task.batchResult, {total:3, passed:1, failed:2});
  assert.equal(task.activities.find(a => a.id === '1').code, 7);
  const log = await h.cli('logs', id);
  assert.match(log, /\[1\] error/);
  assert.match(log, /\[1\] .*exit code 7/);
  await until(() => h.calls().length === 2);
  assert.ok(messages(h)[1].startsWith('[BackSoon ' + id + ' done]'));
  assert.match(messages(h)[1], /3 commands, 1 succeeded, 2 failed/);
  assert.ok(messages(h)[1].endsWith('backsoon logs ' + id));
  await assert.rejects(h.cli('start', '--after-success', id, '--', 'false'), /must have finished successfully/);
});

test('batch validates all commands before starting and keeps the separator literal outside batch mode', async t => {
  const h = sandbox(t);
  for (const args of [['touch','ran'], ['touch','ran',':::'], [':::','true'], ['true',':::',':::','true']])
    await assert.rejects(h.cli('start', '--batch', '--', ...args), /2 to 256/);
  assert.equal(fs.existsSync(path.join(h.dir, 'ran')), false);
  const id = await h.cli('start', '--notify', 'off', '--', 'echo', ':::');
  await h.ended(id);
  assert.equal(await h.cli('logs', id), ':::');
});

test('stopping a batch terminates all its running commands without sending a failure alert', async t => {
  const h = sandbox(t);
  const job = ['sh','-c','echo $$ >> pids; exec sleep 30'];
  const id = await h.cli('start','--batch','--', ...job,':::', ...job);
  await until(() => h.state(id).activities?.length === 2 && fs.existsSync(path.join(h.dir, 'pids')) &&
    fs.readFileSync(path.join(h.dir, 'pids'), 'utf8').trim().split('\n').length === 2);
  await h.cli('stop', id);
  const task = await h.ended(id);
  assert.equal(task.status, 'stopped');
  assert.ok(task.activities.every(a => a.state === 'stopped'));
  for (const pid of fs.readFileSync(path.join(h.dir, 'pids'), 'utf8').trim().split('\n'))
    assert.equal(identity(Number(pid)), null);
  await until(() => h.calls().length);
  assert.equal(messages(h).length, 1);
  assert.ok(messages(h)[0].startsWith('[BackSoon ' + id + ' done]'));
});
