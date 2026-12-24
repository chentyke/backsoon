import assert from 'node:assert/strict';
import test from 'node:test';
import { Output } from '../src/output.js';
import { Estimate, parseReport } from '../src/progress.js';
import { taskPercent } from '../src/task.js';
import { createTaskFormatter } from '../src/web/task-view.js';
import { sandbox, until } from './helpers.js';

const format = createTaskFormatter('en');

test('show and the panel keep Playwright progress when coverage is printed', async t => {
  const h = sandbox(t);
  const id = await h.cli(
    'start', '--notify', 'off', '--no-panel', '--', 'sh', '-c',
    "printf '%s\\n' 'Running 4 tests using 1 worker' '✓ 1 login (5ms)' 'Coverage: 87%'; " +
      'while [ ! -e release ]; do sleep .05; done',
  );
  await until(() => h.state(id).latest === 'Coverage: 87%');
  const view = format.describe(h.state(id));
  const shown = JSON.parse(await h.cli('show', id));
  h.write('release', '');
  await h.ended(id);
  assert.equal(shown.status, 'running');
  assert.deepEqual([shown.percent, view.percent], [25, 25]);
});

function reading(t) {
  const task = { argv: ['tool'], status: 'running', started: 1, progress_at: 1 };
  const output = new Output(sandbox(t).dir, task);
  t.after(() => output.close());
  return { task, line: text => output.line(text) };
}

test('unrelated percentages do not invent progress or reset the last progress time', t => {
  const { task, line } = reading(t);
  for (const text of [
    'Coverage: 87%', 'CPU 98%', 'Cache hit rate: 76%', 'failure rate 12%', 'score 42%',
    '41% of a file', 'step progress 90%', 'progress 45% CPU 30%', '-1%', '101%', '100.1%',
  ]) {
    line(text);
    assert.equal(taskPercent(task), null, text);
    assert.equal(task.progress_at, 1, text);
  }
  assert.equal(format.describe(task).layout, 'indeterminate');
});

test('a percentage on its own or an explicit progress line can report work', t => {
  const { task, line } = reading(t);
  for (const [text, value] of [
    ['0%', 0], [' 15.5 % ', 15.5], ['progress 45%', 45], ['PROGRESS: 60%', 60], ['100.0%', 100],
  ]) {
    line(text);
    assert.equal(taskPercent(task), value, text);
  }
  line('CPU 55%');
  assert.equal(taskPercent(task), 100);
});

test('tool counts take priority over generic percentages in either order', t => {
  const { task, line } = reading(t);
  line('progress 45%');
  line('# tests 4');
  line('# pass 1');
  assert.equal(taskPercent(task), 25);
  task.progress_at = 2;
  line('75%');
  assert.equal(taskPercent(task), 25);
  assert.equal(task.progress_at, 2);
  line('Downloading WebKit from https://example.org/build');
  line('|■■            | 50% of 81.8 MiB');
  line('progress 80%');
  assert.deepEqual(task.activities.map(item => item.done), [1, 50]);
  assert.equal(taskPercent(task), null);
});

test('checks arriving independently of output replace an earlier percentage', t => {
  const { task, line } = reading(t);
  line('70%');
  task.activities = [{ kind: 'checks', state: 'running' }];
  assert.equal(taskPercent(task), 0);
  task.activities[0].state = 'succeeded';
  assert.equal(taskPercent(task), 100);
});

test('a later phase can report explicit progress after a completed suite', t => {
  const { task, line } = reading(t);
  line('70%');
  line('# tests 1');
  line('# pass 1');
  assert.equal(taskPercent(task), 100);
  line('Coverage: 96%');
  line('25%');
  assert.equal(taskPercent(task), 100);
  line('progress 25%');
  assert.equal(taskPercent(task), 25);
  assert.equal(format.describe(task).percent, 25);
  assert.doesNotMatch(format.describe(task).context, /1\/1/);
  assert.equal(task.activities[0].state, 'succeeded');
  line('Downloading WebKit from https://example.org/build');
  assert.equal(taskPercent(task), null);
  line('WebKit downloaded to cache');
  assert.equal(taskPercent(task), null);
  line('PROGRESS: 50%');
  assert.equal(taskPercent(task), 50);
});

test('an old 100% reading cannot suppress a history estimate for a running suite', t => {
  const { task, line } = reading(t);
  line('100%');
  line('Running 4 tests using 1 worker');
  line('✓ 1 login (15ms)');
  assert.equal(taskPercent(task), 25);
  assert.equal(new Estimate([1000, 1100]).update(task, 200), 1050);
  assert.equal(task.percent, null);
});

test('history estimates follow the same check progress as the panel', t => {
  const { task, line } = reading(t);
  line('100%');
  task.activities = [{ kind: 'checks', state: 'running' }];
  const estimate = new Estimate([1000, 1100]);
  assert.equal(estimate.update(task, 200), 1050);
  task.activities[0].state = 'succeeded';
  assert.equal(estimate.update(task, 210), null);
});

test('a completed step cannot cancel a script estimate for the next stage', () => {
  const report = parseReport(JSON.stringify({
    steps: [{ name: 'Build', state: 'succeeded', done: 1, total: 1 }],
    stage: 'Packaging', eta_seconds: 45,
  }));
  const task = { ...report, status: 'running', progress_script: 'report.js', sampled_at: 200 };
  assert.equal(new Estimate().update(task, 200), 245);
  assert.equal(taskPercent(task), null);
  assert.equal(format.describe(task).context, 'Packaging');
  assert.equal(taskPercent({ ...task, percent: 65 }), 65);
  task.activities[0].state = 'failed';
  assert.match(format.describe(task).context, /Build 1\/1 — Failed/);
});

test('a new Node suite starts with its own counts', t => {
  const { task, line } = reading(t);
  for (const value of ['# tests 3', '# pass 2', '# fail 1', '# tests 4', '# pass 1']) line(value);
  assert.equal(taskPercent(task), 25);
  assert.equal(task.activities[0].state, 'running');
});

test('a download reports its own measured progress until another activity starts', t => {
  const { task, line } = reading(t);
  line('Downloading WebKit from https://example.org/build');
  line('|■■            | 50% of 81.8 MiB');
  line('Cache hit rate: 93%');
  assert.equal(taskPercent(task), 50);
  line('Downloading Chromium from https://example.org/build');
  assert.equal(taskPercent(task), null);
});
