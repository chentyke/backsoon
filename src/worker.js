import { locale, msg } from './locale.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Output } from './output.js';
import { commandResult, failureExcerpt, resultSummary } from './task.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { read, save, now, identity, entry, taskLogs } from './store.js';
import { Estimate, pastRange, sample, signalGroup } from './progress.js';
import { ciQuery, sampleCI, setActivity, workflowResult } from './activity.js';
import { Notifications } from './notify.js';
import { trackWorker } from './receiver.js';

const inlineSeconds = 10;

export async function run(dir, ready) {
  const task = read(path.join(dir, 'task.json'));
  Object.assign(task, { worker_pid: process.pid, worker_start: identity(process.pid) });
  const untrack = trackWorker(task);
  try {
    return await runTask(dir, task, ready);
  } finally {
    untrack?.();
  }
}

async function runTask(dir, task, ready) {
  const file = path.join(dir, 'task.json'),
    stopFile = path.join(dir, 'stop');
  save(file, task);
  let requested = false;
  const requestStop = () => {
    requested = true;
  };
  process.on('SIGTERM', requestStop);
  process.on('SIGINT', requestStop);
  const stopping = () => requested || fs.existsSync(stopFile);
  const history = task.auto ? pastRange(path.dirname(dir), task) : null;
  let inline = task.auto && (!history || history[0] - task.started < inlineSeconds);
  let timer;
  // Only this worker chooses how to return the result. The command never restarts.
  function background() {
    if (!inline) return;
    inline = false;
    clearTimeout(timer);
    ready();
  }
  const notices = task.notify_thread ? new Notifications(dir, task, background) : null;
  const output = new Output(dir, task, notices);
  const ci = ciQuery(task.argv);
  const monitorChecks = ci && !task.progress_script;
  if (ci && task.attached_pid) ci.bin = 'gh';
  const ciController = new AbortController();
  let ciRead, nextCI = 0;
  function recordChecks(items) {
    if (!items || !monitorChecks) return;
    items.sort((a, b) => a.id.localeCompare(b.id));
    if (JSON.stringify(task.activities) !== JSON.stringify(items)) {
      task.activities = items;
      task.progress_at = task.updated = now();
    }
  }
  function checkCI() {
    return sampleCI(ci, task.attached_cwd || task.cwd, ciController.signal).then(({ items }) => {
      recordChecks(items);
    }).catch(() => {
      // A missed progress reading does not establish the final workflow result.
    }).finally(() => { nextCI = now() + ci.interval; ciRead = null; });
  }
  let child,
    sampleController,
    sampling,
    nextSample = 0;
  function startSample() {
    const controller = new AbortController();
    sampleController = controller;
    sampling = sample(task, dir, task.attached_pid || child.pid, controller.signal)
      .then(
        (report) => {
          const fresh = Object.entries(report.alerts).filter(
            ([key]) => !Object.hasOwn(task.alerts || {}, key),
          );
          if (['percent', 'stage', 'blocker', 'phase', 'activities'].some(key =>
            JSON.stringify(task[key]) !== JSON.stringify(report[key]))) task.progress_at = now();
          Object.assign(task, report);
          if (fresh.length && child.exitCode == null && !child.signalCode)
            output.alert(fresh.map(([k, v]) => k + ': ' + v).join('\n'));
        },
        (e) => {
          if (!controller.signal.aborted) task.progress_error = e.message;
        },
      )
      .finally(() => {
        task.updated = now();
        nextSample = now() + task.progress_interval;
        sampling = null;
      });
  }
  if (inline) timer = setTimeout(background, inlineSeconds * 1000);
  else ready();
  try {
    if (stopping()) task.status = 'stopped';
    else {
      const helper = task.batch ? '_batch' : task.watch ? '_watch' : task.attached_pid ? '_observe' : null;
      const argv = helper ? [process.execPath, entry, helper, dir] : task.argv;
      child = spawn(argv[0], argv.slice(1), {
        cwd: task.cwd,
        detached: true,
        stdio: task.watch || task.batch ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
      });
      if (ci && !ci.pr && task.progress_script && !task.attached_pid) ciRead = checkCI();
      if (task.watch || task.batch) child.on('message', item => {
        setActivity(task, item, now());
        if (task.batch && item.state === 'failed' && !task.first_failure && !stopping()) {
          task.first_failure = item.id;
          if (task.activities.some(other => other.state === 'running'))
            output.alert(msg('batchFailed', { index: item.id, id: task.id }), 'batch');
        }
      });
      let closed = false,
        failure;
      child.on('error', (e) => {
        failure = e;
      });
      child.on('close', () => {
        closed = true;
      });
      output.stream(child.stdout);
      output.stream(child.stderr);
      task.status = 'running';
      save(file, task);
      const estimate = new Estimate(task.auto ? history : pastRange(path.dirname(dir), task));
      let stopAt = null,
        lastWrite = 0,
        savedUpdate;
      while (true) {
        const t = now();
        if (stopAt == null && stopping()) {
          task.status = 'stopping';
          save(file, task);
          sampleController?.abort();
          signalGroup(child.pid, 'SIGTERM');
          stopAt = t;
        }
        if (stopAt != null && t - stopAt >= 1.5) signalGroup(child.pid, 'SIGKILL');
        if (closed && (stopAt == null || t - stopAt >= 1.5 || !signalGroup(child.pid, 0))) break;
        if (stopAt == null && !closed) {
          if (monitorChecks && !ciRead && t >= nextCI) ciRead = checkCI();
          if (t - (task.checked_at || 0) >= 5) task.checked_at = task.updated = t;
          if (task.warn_after && !task.warned_at && t - task.started >= task.warn_after) {
            task.warned_at = task.updated = t;
            notices?.send(msg('warnAfter', { seconds: task.warn_after }), 'reminder');
          }
          if (child.pid && task.progress_script && !sampling && t >= nextSample) startSample();
        }
        const finish = estimate.update(task, t);
        if (task.estimated_finish !== finish || task.estimated_finish_range !== estimate.window) {
          task.estimated_finish = finish;
          task.estimated_finish_range = estimate.window;
          task.estimate_from_history = !!estimate.history && estimate.history === estimate.window;
          task.updated = t;
        }
        if (task.updated !== savedUpdate && t - lastWrite >= 0.2) {
          save(file, task);
          lastWrite = t;
          savedUpdate = task.updated;
        }
        await sleep(65);
      }
      sampleController?.abort();
      await sampling;
      if (task.progress_script && !stopping() && child.pid) {
        startSample();
        const check = setInterval(() => {
          if (stopping()) sampleController.abort();
        }, 80);
        try {
          await sampling;
        } finally {
          clearInterval(check);
        }
      }
      let workflow;
      if (!stopping() && !failure) {
        await ciRead;
        if (!task.attached_pid) workflow = await workflowResult(task.argv, ci, task.cwd, ciController.signal);
        if (workflow) {
          task.workflow_conclusion = workflow.workflow_conclusion;
          recordChecks(workflow.items);
        } else if (monitorChecks) await checkCI();
      }
      if (failure) throw failure;
      const code = child.signalCode ? -os.constants.signals[child.signalCode] : child.exitCode;
      Object.assign(task, commandResult(code, Boolean(task.attached_pid), stopping()));
      if (workflow && task.status === 'succeeded') task.status = workflow.status;
      if (task.status === 'succeeded' && output.completed != null)
        Object.assign(task, {
          percent: 100,
          stage: msg('bazelDone', { count: output.completed.toLocaleString(locale) }),
        });
    }
  } catch (e) {
    if (child?.pid && child.exitCode == null && !child.signalCode) signalGroup(child.pid, 'SIGKILL');
    output.line(e.message);
    task.status = 'failed';
  } finally {
    sampleController?.abort();
    await sampling;
    ciController.abort();
    await ciRead;
    output.close();
    process.off('SIGTERM', requestStop);
    process.off('SIGINT', requestStop);
  }
  task.checked_at = task.ended = task.updated = now();
  if (task.batch) {
    const items = task.activities || [];
    for (const item of items) {
      if (item.state === 'running') item.state = 'stopped';
    }
    const passed = items.filter(item => item.state === 'succeeded').length;
    const failed = items.filter(item => item.state === 'failed').length;
    task.batchResult = { total: task.batch.length, passed, failed };
    task.stage = msg('batchSummary', task.batchResult);
  }
  Object.assign(task, {
    estimated_finish: null,
    estimated_finish_range: null,
    estimate_from_history: false,
  });
  clearTimeout(timer);
  if (inline && process.connected) {
    task.notify = 'off';
    task.notify_thread = null;
    save(file, task);
    ready('inline');
    return;
  }
  save(file, task);
  if (!notices) return;
  const { state, code } = resultSummary(task, msg);
  const failed = task.status === 'failed' && failureExcerpt(taskLogs(dir, task), task.first_failure);
  if (failed) {
    const output = task.batch ? task.stage + '\n' + failed : failed;
    await notices.send(msg('finishedFailed', { state, code, output, id: task.id }), 'done');
  } else if (task.batch) {
    await notices.send(state + code + '\n' + task.stage, 'done');
  } else {
    await notices.send(msg('finished', { state, code, output: task.latest || msg('none') }), 'done');
  }
}
