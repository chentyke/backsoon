import test from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, until, port } from './helpers.js';
import { failureExcerpt } from '../src/task.js';
import { taskLogs } from '../src/store.js';

const cause = 'Error: missing module';
const lines = Array.from({ length: 100 }, (_, i) => 'cleanup ' + i);
const script = 'echo "' + [cause, ...lines].join('\n') + '"; exit 7';

test('a clean check before an error does not take its place in a short notice', () => {
  const output = ['0 errors, 0 failures', cause, ...lines.slice(-10)];
  assert.equal(failureExcerpt(output), [cause, '…', ...lines.slice(-6)].join('\n'));
});

test('old flags, settings and passing checks do not displace the actual error', t => {
  const h = sandbox(t);
  h.write('output.prev', [
    'npm test -- --fail-fast private-label', 'env: ON_ERROR=private-setting',
    'PASS tests/errorBoundary.test.ts', 'PASS handles error: retry', 'Errors: 0, Failures: 0',
    '✔ failure queued after a new prompt (3ms)', '✓ retries on failure', 'ok 1 - handles failure',
  ].join('\n') + '\n');
  h.write('output.log', [cause, ...lines].join('\n'));
  const log = taskLogs(h.dir, {status: 'failed'});
  assert.equal(log[0], cause);
  assert.equal(failureExcerpt(log), [cause, '…', ...lines.slice(-6)].join('\n'));
});

test('a passing test summary cannot hide a compiler error or a qualified exception', () => {
  for (const error of ['error[E0308]: mismatched types', 'java.lang.NullPointerException: argument']) {
    const excerpt = failureExcerpt(['# fail 0', 'ℹ fail 0', error, ...lines]);
    assert.equal(excerpt.split('\n')[0], error);
  }
});

test('indented errors survive rotation, including the first failed batch member', t => {
  const h = sandbox(t);
  for (const first_failure of [undefined, '2']) {
    const label = first_failure ? '[2] ' : '';
    const expected = label + '    TypeError: missing option';
    h.write('output.prev', (first_failure ? '[1] Error: unrelated\n' : '') +
      label + 'test --fail-fast\n' + expected + '\n');
    h.write('output.log', lines.join('\n'));
    const log = taskLogs(h.dir, {status: 'failed', first_failure});
    assert.equal(log[0], expected);
    assert.ok(failureExcerpt(log, first_failure).startsWith(expected + '\n…\n'));
  }
});

test('notices keep the diagnostic after a long compiler path and preserve the batch number', () => {
  const error = '/module'.repeat(52) + '/main.swift:130: error: missing type';
  for (const tail of [lines, []]) {
    const excerpt = failureExcerpt(['[12] ' + error, ...tail], '12');
    const first = excerpt.split('\n')[0];
    assert.match(first, /^\[12\] .*main\.swift:130: error: missing type$/);
    assert.ok(first.length <= 240);
  }
});

test('a notice clips both the diagnostic and the six final lines', () => {
  const detail = 'x'.repeat(4096);
  const excerpt = failureExcerpt([cause + detail, ...Array(100).fill(detail)]);
  assert.deepEqual(excerpt.split('\n').map(line => line.length), [240, 1, 240, 240, 240, 240, 240, 240]);
});

test('failed logs retain an early cause and the latest output within 80 lines', async t => {
  const h = sandbox(t);
  const id = await h.cli('start', '--', 'sh', '-c', script);
  assert.equal((await h.ended(id)).code, 7);
  const logs = (await h.cli('logs', id)).split('\n');
  assert.equal(logs[0], cause);
  assert.deepEqual(logs.slice(1), ['…', ...lines.slice(-78)]);
  const call = await until(() => h.calls().at(-1));
  const message = call[call.indexOf('--message') + 1];
  assert.ok(message.includes([cause, '…', ...lines.slice(-6)].join('\n')));
  assert.ok(!message.includes('cleanup 93'));
});

test('inline failures show the same diagnostic without changing the exit code', async t => {
  const h = sandbox(t);
  await assert.rejects(h.cli('start', '--auto', '--', 'sh', '-c', script), error => {
    assert.equal(error.code, 7);
    assert.equal(error.stdout.trim().split('\n')[0], cause);
    return true;
  });
});

test('the panel keeps a diagnostic beyond the 64 KiB tail of the rotated file', async t => {
  const h = sandbox(t);
  h.env.BACKSOON_PORT = String(await port());
  const id = await h.cli('start', '--notify', 'off', '--', 'false');
  await h.ended(id);
  h.write('tasks/' + id + '/output.prev', '0 errors\n' + cause + '\n' + '    at frame\n'.repeat(8000));
  h.write('tasks/' + id + '/output.log', lines.join('\n') + '\n');
  const url = await h.cli('panel', '--all');
  const logs = await (await fetch(url + 'api/logs/' + id)).json();
  assert.equal(logs[0], cause);
  assert.deepEqual(logs, (await h.cli('logs', id)).split('\n'));
});

test('a failed batch keeps the first failed command’s cause above another command’s logs', async t => {
  const h = sandbox(t);
  const id = await h.cli('start', '--batch', '--notify', 'off', '--',
    'sh', '-c', 'echo "Error: first job"; exit 7', ':::',
    'sh', '-c', 'while [ ! -e release ]; do sleep .05; done; seq 100; echo "0 errors"');
  await until(() => h.state(id).first_failure);
  h.write('release', '');
  assert.equal((await h.ended(id)).status, 'failed');
  const logs = (await h.cli('logs', id)).split('\n');
  assert.equal(logs[0], '[1] Error: first job');
  assert.equal(logs.at(-1), '[2] 0 errors');
});

test('a failure near the end, empty output and successful tails keep their original lines', t => {
  const h = sandbox(t);
  h.write('output.log', [...lines, cause].join('\n'));
  assert.deepEqual(taskLogs(h.dir, { status: 'failed' }), [...lines.slice(-79), cause]);
  h.write('output.log', '');
  assert.deepEqual(taskLogs(h.dir, { status: 'failed' }), []);
  h.write('output.log', [cause, ...lines].join('\n'));
  assert.deepEqual(taskLogs(h.dir, { status: 'succeeded' }), lines.slice(-80));
});
