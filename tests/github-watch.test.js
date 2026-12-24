import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ciQuery, sampleCI, workflowResult } from '../src/activity.js';
import { entry } from '../src/store.js';
import { createTaskFormatter } from '../src/web/task-view.js';
import { catalogs } from '../src/web/i18n.js';
import { exec, sandbox, until } from './helpers.js';

const format = createTaskFormatter('en');

function watcher(t, conclusion) {
  const h = sandbox(t);
  h.write('gh', `#!/bin/sh
case "$1 $2" in
  'run watch')
    printf '%s\\n' "$@" >> watched
    echo 'original output'
    case " $* " in *' --exit-status '*) exit "$WATCH_EXIT";; esac ;;
  'run view')
    case "$*" in 'run view -R org/repo 17 --json '*)
      if [ "$7" = jobs ]; then echo '{"jobs":[]}'; exit 0; fi
      case ",$7," in *,status,*) ;; *) exit 2;; esac
      case ",$7," in *,conclusion,*) ;; *) exit 2;; esac
      cat snapshot ;;
    *) exit 2;; esac ;;
  *) exit 2 ;;
esac`);
  fs.chmodSync(path.join(h.dir, 'gh'), 0o700);
  h.env.WATCH_EXIT = conclusion && conclusion !== 'success' ? '1' : '0';
  if (conclusion) h.write('snapshot', JSON.stringify({
    status: 'completed', conclusion,
    jobs: [{ name: 'Optional', status: 'completed', conclusion: 'failure' }],
  }));
  return h;
}

for (const exitStatus of [false, true]) {
  for (const conclusion of ['failure', 'cancelled', 'success', null]) {
    test(`gh run watch ${conclusion ?? 'unavailable'} with --exit-status=${exitStatus}`, async t => {
      const h = watcher(t, conclusion);
      const passed = conclusion === 'success' || (!conclusion && exitStatus);
      const argv = ['gh', 'run', 'watch', '17', '-R', 'org/repo', '--compact'];
      if (exitStatus) argv.push('--exit-status');
      const id = await h.cli('start', '--no-panel', '--notify', 'off', '--', ...argv);
      const task = await h.ended(id);
      assert.deepEqual(task.argv, argv);
      assert.equal(task.latest, 'original output');
      assert.equal(fs.readFileSync(path.join(h.dir, 'watched'), 'utf8'), argv.slice(1).join('\n') + '\n');
      assert.equal(task.code, exitStatus ? Number(h.env.WATCH_EXIT) : 0);
      const launch = () => h.cli('start', '--auto', '--no-panel', '--notify', 'off',
        '--after-success', id, '--', 'touch', 'installed');
      if (passed) await launch();
      else await assert.rejects(launch(), /must have finished successfully/);
      assert.equal(fs.existsSync(path.join(h.dir, 'installed')), passed);
      assert.equal(task.status, passed ? 'succeeded' : !conclusion ? 'exited' : 'failed');
      assert.equal(task.workflow_conclusion, conclusion);
      if (conclusion) assert.equal(task.activities[0].state, 'failed');
    });
  }
}

for (const conclusion of ['failure', 'cancelled', null]) {
  test('inline result, panel and queued notice agree when the watcher exits zero for ' + conclusion, async t => {
    const h = watcher(t, conclusion);
    const args = ['--', 'gh', 'run', 'watch', '17', '-R', 'org/repo'];
    const expected = conclusion ? catalogs.en.workflowConclusion.replace('{conclusion}', conclusion)
      : catalogs.en.workflowUnverified;
    await assert.rejects(exec(entry, ['start', '--auto', ...args], { cwd: h.dir, env: h.env }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, 'original output\n');
      const id = error.stderr.match(/\[BackSoon ([a-f0-9]{12}) done\]/)[1];
      assert.equal(h.state(id).code, 0);
      assert.ok(error.stderr.includes(expected), error.stderr);
      assert.equal(format.describe(h.state(id)).context, expected);
      return true;
    });
    assert.deepEqual(h.calls(), []);
    const id = await h.cli('start', ...args);
    await h.ended(id);
    const notice = await until(() => h.calls()[0]);
    assert.ok(notice[notice.indexOf('--message') + 1].includes(expected));
  });
}

test('repository flags are preserved even before the watch subcommand', () => {
  const argv = ['/usr/bin/gh', 'run', '-R', 'org/repo', 'watch', '17', '--exit-status=false'];
  const source = ciQuery(argv);
  assert.deepEqual(source.args, ['run', 'view', '-R', 'org/repo', '17', '--json', 'jobs,status,conclusion,attempt']);
  assert.equal(source.exitStatus, false);
  assert.equal(argv[2], '-R');
});

test('a custom progress script cannot certify a failed workflow', async t => {
  const h = watcher(t, 'failure');
  h.write('progress.mjs', `console.log(JSON.stringify({percent:100, stage:'Progress complete'}))`);
  const id = await h.cli('start', '--progress-script', 'progress.mjs', '--no-panel', '--notify', 'off',
    '--', 'gh', 'run', 'watch', '17', '-R', 'org/repo');
  const task = await h.ended(id);
  assert.equal(task.stage, 'Progress complete');
  assert.equal(task.status, 'failed');
  assert.equal(task.code, 0);
  assert.equal(task.workflow_conclusion, 'failure');
});

test('a successful run cannot hide failure of the watch command', async t => {
  const h = watcher(t, 'success');
  h.env.WATCH_EXIT = '7';
  const id = await h.cli('start', '--no-panel', '--notify', 'off',
    '--', 'gh', 'run', 'watch', '17', '-R', 'org/repo', '--exit-status');
  const task = await h.ended(id);
  assert.equal(task.status, 'failed');
  assert.equal(task.code, 7);
  assert.equal(task.workflow_conclusion, 'success');
});

test('completed jobs cannot certify a run that is still in progress', async t => {
  const h = watcher(t, null);
  h.write('snapshot', JSON.stringify({
    status: 'in_progress', jobs: [{name: 'Build', status: 'completed', conclusion: 'success'}],
  }));
  const id = await h.cli('start', '--no-panel', '--notify', 'off',
    '--', 'gh', 'run', 'watch', '17', '-R', 'org/repo');
  const task = await h.ended(id);
  assert.equal(task.activities[0].state, 'succeeded');
  assert.equal(task.status, 'exited');
  assert.equal(task.code, 0);
});

for (const conclusion of ['failure', 'success', null]) {
  test(`a batch checks the whole GitHub run when the watcher exits zero (${conclusion ?? 'unavailable'})`, async t => {
    const h = watcher(t, conclusion);
    const id = await h.cli('start', '--batch', '--no-panel', '--notify', 'off', '--',
      'gh', 'run', 'watch', '17', '-R', 'org/repo', ':::', 'true');
    const task = await h.ended(id);
    const passed = conclusion === 'success';
    assert.equal(task.status, passed ? 'succeeded' : 'failed');
    assert.equal(task.code, passed ? 0 : 1);
    const watch = task.activities.find(item => item.id === '1');
    assert.equal(watch.code, 0);
    assert.equal(watch.workflow_conclusion, conclusion);
    assert.deepEqual(task.batchResult, { total: 2, passed: passed ? 2 : 1, failed: passed ? 0 : 1 });
    if (!passed) await assert.rejects(h.cli('start', '--no-panel', '--notify', 'off',
      '--after-success', id, '--', 'touch', 'installed'), /must have finished successfully/);
  });
}

test('the last repository flag wins even when earlier flags precede the command', () => {
  const argv = ['gh', '-R', 'wrong/repo', '--repo=also/wrong', 'run', 'watch', '17', '-R', 'org/repo'];
  assert.deepEqual(ciQuery(argv).args.slice(0, 5), ['run', 'view', '-R', 'org/repo', '17']);
  assert.deepEqual(ciQuery(['gh', '-Rwrong/repo', 'run', 'watch', '17', '-R', 'org/repo'])
    .args.slice(0, 5), ['run', 'view', '-R', 'org/repo', '17']);
});

test('a batch verifies repeated leading repository flags and accepts compact watch options', async t => {
  const h = sandbox(t);
  h.write('gh', `#!/bin/sh
case "$*" in
  *"run watch "*) exit 0 ;;
  "run view -R org/repo 17 "*) result=failure ;;
  "run view -R org/repo 18 "*) result=success ;;
  *) exit 2 ;;
esac
printf '{"status":"completed","attempt":1,"conclusion":"%s"}' "$result"`);
  fs.chmodSync(path.join(h.dir, 'gh'), 0o700);
  const id = await h.cli('start', '--batch', '--no-panel', '--notify', 'off', '--',
    'gh', '-R', 'org/repo', '-R', 'org/repo', 'run', 'watch', '17', ':::',
    'gh', 'run', 'watch', '18', '-R', 'org/repo', '-i3', '--compact=false', '--exit-status=1');
  const task = await h.ended(id);
  const outcomes = task.activities.sort((a, b) => a.id.localeCompare(b.id))
    .map(item => [item.code, item.state, item.workflow_conclusion]);
  assert.deepEqual(outcomes, [[0, 'failed', 'failure'], [0, 'succeeded', 'success']]);
});

test('a zero --exit-status cannot certify a workflow still reported as running', async t => {
  const h = watcher(t, null);
  h.write('snapshot', JSON.stringify({ attempt: 2, status: 'in_progress', jobs: [] }));
  const id = await h.cli('start', '--no-panel', '--notify', 'off', '--',
    'gh', 'run', 'watch', '17', '-R', 'org/repo', '--exit-status');
  assert.equal((await h.ended(id)).status, 'exited');
});

function rerun(t, initial, final) {
  const h = sandbox(t);
  h.write('first', JSON.stringify({ attempt: 2, ...initial }));
  if (final) h.write('final', JSON.stringify(final));
  h.write('gh', `#!/bin/sh
case "$1 $2" in
  'run watch') exit 0 ;;
  'run view')
    echo "$*" >> queries
    if [ ! -e sampled ]; then touch sampled; cat first
    else cat final
    fi ;;
esac`);
  fs.chmodSync(path.join(h.dir, 'gh'), 0o700);
  return h;
}

for (const batch of [false, true]) {
  test(`a newer successful attempt cannot certify the watched run (batch=${batch})`, async t => {
    const h = rerun(t, { status: 'in_progress' },
      { attempt: 3, status: 'completed', conclusion: 'success' });
    const id = await h.cli('start', ...(batch ? ['--batch'] : []), '--no-panel', '--notify', 'off', '--',
      'gh', 'run', 'watch', '17', '--exit-status', ...(batch ? [':::', 'true'] : []));
    const task = await h.ended(id);
    assert.equal(task.status, batch ? 'failed' : 'exited');
    const queries = fs.readFileSync(path.join(h.dir, 'queries'), 'utf8').trim().split('\n');
    assert.match(queries[0], /--json \S*attempt/);
    assert.match(queries.at(-1), /--attempt 2\b/);
  });
}

test('a previously observed cancellation survives a failed final query', async t => {
  const h = rerun(t, { status: 'completed', conclusion: 'cancelled' }, null);
  const id = await h.cli('start', '--no-panel', '--notify', 'off', '--',
    'gh', 'run', 'watch', '17', '--exit-status');
  const task = await h.ended(id);
  assert.equal(task.status, 'failed');
  assert.equal(task.workflow_conclusion, 'cancelled');
});

test('a final success cannot identify an earlier unnumbered running attempt', async t => {
  const h = rerun(t, { attempt: null, status: 'in_progress' },
    { attempt: 3, status: 'completed', conclusion: 'success' });
  const id = await h.cli('start', '--no-panel', '--notify', 'off', '--', 'gh', 'run', 'watch', '17');
  assert.equal((await h.ended(id)).status, 'exited');
});

test('intermediate checks cannot silently switch from an unnumbered run to a newer one', async t => {
  const h = rerun(t, { attempt: null, status: 'in_progress' },
    { attempt: 3, status: 'completed', conclusion: 'success' });
  const argv = [path.join(h.dir, 'gh'), 'run', 'watch', '17', '--exit-status'];
  const source = ciQuery(argv);
  await sampleCI(source, h.dir);
  await sampleCI(source, h.dir);
  assert.equal((await workflowResult(argv, source, h.dir)).status, 'exited');
});

test('a confirmed success for the watched attempt also works with a progress script', async t => {
  const h = rerun(t, { status: 'in_progress' },
    { attempt: 2, status: 'completed', conclusion: 'success' });
  h.write('progress.mjs', 'console.log(JSON.stringify({stage:"running my script"}))');
  const id = await h.cli('start', '--no-panel', '--notify', 'off', '--progress-script', 'progress.mjs',
    '--', 'gh', 'run', 'watch', '17');
  const task = await h.ended(id);
  assert.equal(task.status, 'succeeded');
  assert.equal(task.stage, 'running my script');
  assert.match(fs.readFileSync(path.join(h.dir, 'queries'), 'utf8'), /--attempt 2\b/);
});

test('job details alone neither certify a run nor override a successful --exit-status', async t => {
  const h = watcher(t, null);
  h.write('snapshot', JSON.stringify({ jobs: [{ name: 'Build', status: 'completed', conclusion: 'success' }] }));
  for (const option of [[], ['--exit-status']]) {
    const id = await h.cli('start', '--notify', 'off', '--', 'gh', 'run', 'watch', '17', '-R', 'org/repo', ...option);
    const task = await h.ended(id);
    assert.equal(task.status, option.length ? 'succeeded' : 'exited');
    assert.equal(task.activities[0].state, 'succeeded');
  }
});

test('a saved watcher exit alone cannot authorize a new follow-up', async t => {
  const h = sandbox(t);
  const argv = ['gh', 'run', 'watch', '17'];
  for (const batch of [false, true]) {
    const id = await h.cli('start', '--notify', 'off', '--', 'true');
    const saved = await h.ended(id);
    // A result recorded without a workflow conclusion can say "succeeded" solely because gh exited 0.
    if (batch) {
      saved.batch = [argv, ['true']];
      saved.activities = [{ id: '1', kind: 'command', state: 'succeeded', code: 0 }];
    } else saved.argv = argv;
    h.write('tasks/' + id + '/task.json', JSON.stringify(saved));
    await assert.rejects(h.cli('start', '--auto', '--notify', 'off', '--after-success', id, '--',
      'touch', 'installed'), /must have finished successfully/);
    assert.equal(fs.existsSync(path.join(h.dir, 'installed')), false);
  }
});
