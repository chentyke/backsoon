import fs from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { completionTurns, identity, mailbox, optional, save, taskId, withFileLock } from './store.js';
import { msg } from './locale.js';
import { openAppServer, turnFinished } from './rpc.js';

export const receiverEvents = ['UserPromptSubmit', 'PostToolUse', 'Stop', 'Interrupt', 'PreToolUse'];
// The app reports the namespaced clock.sleep function as "clocksleep".
export const sleepMatcher = '^clocksleep$';
const handoffDelay = 750;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const outcomes = new Set(['succeeded', 'failed', 'exited', 'stopped', 'interrupted']);
const profile = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

export { completionTurns };

async function latestOpenTurn(task) {
  const reader = openAppServer(task.codex);
  try {
    const deadline = Date.now() + 2000;
    await reader.api.initialize(deadline);
    const { data } = await reader.api.call('thread/turns/list', {
      threadId: task.notify_thread, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    }, deadline);
    const turn = data[0];
    if (uuid.test(turn?.id) && ['inProgress', 'interrupted'].includes(turn.status) && !turnFinished(turn))
      return turn.id;
  } finally {
    reader.close();
  }
}

// Desktop can start a turn from a tool result, without a UserPromptSubmit hook.
// Capture the ID while the originating command is executing. Only a hook from
// that exact turn can confirm it and acknowledge a notice.
export async function prepareOriginReceiver(task) {
  const chat = task.notify_thread;
  if (task.notify !== 'steer' || task.remote || !process.env.CODEX_APP_TOOLS_PIPE_PATH ||
      chat !== process.env.CODEX_THREAD_ID) return;
  const dir = mailbox(chat);
  if (!dir || !fs.existsSync(path.join(profile(), 'hooks.json'))) return;
  const active = path.join(dir, 'turn.json');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return await withFileLock(path.join(dir, 'lock'), async () => {
      const owner = optional(active);
      const turn = await latestOpenTurn(task).catch(() => null);
      task.origin_turn = turn || owner?.turn || owner?.expected;
      if (turn && owner?.turn !== turn && owner !== turn && owner?.expected !== turn)
        save(active, { expected: turn });
      return Boolean(turn && owner?.turn === turn && owner.started && identity(owner.pid) === owner.started);
    });
  } catch {
    // Direct delivery and Desktop's queue are still available to the worker.
  }
}

// An in-flight job can be in a different working directory. Expose only its
// worker identity and the originating turn, never a command or output.
export function trackWorker(task) {
  const dir = mailbox(task.notify_thread);
  if (!dir || task.remote || task.notify !== 'steer' || !uuid.test(task.origin_turn)) return;
  const file = path.join(dir, task.id + '.running');
  try {
    save(file, { turn: task.origin_turn, pid: task.worker_pid, started: task.worker_start });
    return () => fs.rmSync(file, { force:true });
  } catch { /* A missing optional sleep hook cannot prevent command execution. */ }
}

// A native sleep can't be interrupted by a PostToolUse hook. Give results
// already in transit a short chance to arrive, then hand off. Blocking this
// hook for the requested sleep duration would also block user input.
async function interruptibleSleep(dir, turn, duration, write) {
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 43_200_000) return;
  const active = path.join(dir, 'turn.json');
  const deadline = Date.now() + Math.min(duration, handoffDelay);
  function state() {
    const owner = optional(active);
    // A Desktop follow-up can start without UserPromptSubmit. A live worker
    // can prevent sleep in that case, but only the owner may pick up a notice.
    if (owner && owner.turn !== turn && owner.expected !== turn) return 'unrelated';
    const live = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{12}\.(running|json|delivery)$/.test(name)) continue;
      const file = path.join(dir, name), record = optional(file);
      if (!name.endsWith('.running')) {
        if (owner && record?.state === 'unsent') return 'ready';
        if (owner && record?.state === 'pending' && record.expectedTurn === turn) return 'ready';
        continue;
      }
      // Workers outlive their launch turn. Leave short timers in later turns alone.
      if (!uuid.test(record?.turn) || (!owner && record.turn === turn)) continue;
      if (record.turn !== turn && duration <= handoffDelay) continue;
      try {
        if (record.started && identity(record.pid) === record.started) live.push(name.slice(0,12));
        else fs.rmSync(file, {force:true});
      } catch { /* An unreadable process is not proof of a running task. */ }
    }
    return live.length ? live : 'idle';
  }
  const first = state();
  if (first === 'unrelated' || first === 'idle') return;
  let timer, watcher;
  try {
    if (Array.isArray(first)) await new Promise(resolve => {
      const check = () => {
        try { if (!Array.isArray(state())) resolve(); }
        catch { resolve(); }
      };
      try { watcher = fs.watch(dir, check); } catch { return resolve(); }
      watcher.on('error', resolve);
      timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      check(); // A result may have arrived before watch() was installed.
    });
  } finally {
    clearTimeout(timer);
    watcher?.close();
  }
  const jobs = state();
  if (jobs === 'unrelated') return;
  if (Array.isArray(jobs) && duration > handoffDelay) {
    write({hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'deny',
      permissionDecisionReason: '[BackSoon ' + jobs.join(', ') + '] ' + msg('handoff')}});
    return;
  }
  // If the last worker finished during the check, its notice may already
  // be on the way through Desktop. Never restart the original long timer.
  write({hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'allow',
    updatedInput:{duration_ms:1}}});
}

// Keep a minimal receipt request for locally queued messages. Only a
// definitely unsent notification may be picked up again as a new message.
export async function rememberNotice(task, state) {
  const dir = mailbox(task.notify_thread);
  if (!dir || task.remote || !taskId.test(task.id) || !['steer','resume'].includes(task.notify)) return;
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  return withFileLock(path.join(dir, 'lock'), () => {
    const file = path.join(dir, task.id + '.delivery');
    const received = completionTurns(task.notify_thread)[task.id];
    if (received) return received;
    if (state === 'retry') {
      fs.rmSync(file, {force:true});
    } else {
      save(file, {id:task.id, state, status:task.status, code:task.code, batchResult:task.batchResult});
    }
  });
}

export async function recordCompletion(chat, id, turnId) {
  const dir = mailbox(chat);
  if (!dir || !taskId.test(id) || !turnId) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await withFileLock(path.join(dir, 'lock'), () => {
    const turns = completionTurns(chat);
    turns[id] = turnId;
    save(path.join(dir, 'completions.json'), turns);
    fs.rmSync(path.join(dir, id + '.delivery'), {force:true});
  });
}

// Queues that don't return a turn ID can deliver several notices in one message.
export function hasCompletion(item, id) {
  return item.type === 'userMessage' && item.content?.some(part => {
    if (part.type !== 'text' || !/^\[BackSoon [a-f0-9]{12} done\] /.test(part.text)) return false;
    for (const match of part.text.matchAll(/^\[BackSoon ([a-f0-9]{12}) done\] /gm)) {
      if (id === '*' || match[1] === id) return true;
    }
    return false;
  });
}

// Only identifiers and process results enter hook context. Names, commands and
// subprocess output are user-controlled and stay in the task record.
function summary(ticket) {
  if (!taskId.test(ticket.id)) return null;
  const inspect = msg('alertTriggered', { message: 'backsoon show ' + ticket.id + '\nbacksoon logs ' + ticket.id });
  if (ticket.status === 'running') {
    const prefix = '[BackSoon ' + ticket.id + '] ';
    if (Number.isSafeInteger(ticket.failedIndex))
      return prefix + msg('batchFailed', { index: ticket.failedIndex, id: ticket.id });
    if (Number.isFinite(ticket.seconds))
      return prefix + msg('warnAfter', { seconds: ticket.seconds });
    return prefix + inspect;
  }
  if (!outcomes.has(ticket.status)) return null;
  // A successful watcher can report a failed or inconclusive workflow.
  // Keep the raw command code in show, without adding untrusted output to the hook.
  const inspectResult = ticket.code === 0 && ['failed', 'exited'].includes(ticket.status);
  const code = !inspectResult && Number.isSafeInteger(ticket.code) ? ', exit code ' + ticket.code : '';
  const counts = ticket.batchResult;
  const batch = counts && [counts.total, counts.passed, counts.failed].every(Number.isSafeInteger)
    ? '\n' + msg('batchSummary', counts) : '';
  const details = [];
  if (ticket.includeAlert) details.push(inspect);
  else {
    if (inspectResult) details.push('backsoon show ' + ticket.id);
    if (ticket.status === 'failed') details.push('backsoon logs ' + ticket.id);
  }
  return ['[BackSoon ' + ticket.id + ' done] ' + ticket.status + code + batch, ...details].join('\n');
}

export async function receive({session_id: chat, turn_id: turn, hook_event_name: event, tool_name, tool_input, prompt},
  write = value => fs.writeSync(1, JSON.stringify(value) + '\n')) {
  const dir = mailbox(chat);
  if (!dir || !uuid.test(turn) || !receiverEvents.includes(event)) return;
  if (event === 'UserPromptSubmit') fs.mkdirSync(dir, {recursive:true, mode:0o700});
  else if (!fs.existsSync(dir)) return;
  if (event === 'PreToolUse') {
    if (tool_name === 'clocksleep') await interruptibleSleep(dir, turn, tool_input?.duration_ms, write);
    return;
  }
  await withFileLock(path.join(dir, 'lock'), () => {
    const active = path.join(dir, 'turn.json');
    const owner = optional(active);
    if (event !== 'UserPromptSubmit' && owner?.expected !== turn && owner?.turn !== turn && owner !== turn) return;
    if (owner?.turn !== turn || owner.pid !== process.ppid) {
      // Codex launches the hook. Record its parent and start time so a closed
      // app or a reused PID cannot keep a completion waiting for a dead turn.
      let started;
      try { started = identity(process.ppid); } catch { /* The normal timeout still applies. */ }
      save(active, {turn, pid:process.ppid, started});
    }
    const pending = [], confirmed = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{12}\.(json|delivery)$/.test(name)) continue;
      const file = path.join(dir, name), ticket = optional(file);
      if (name.endsWith('.delivery')) {
        if (event === 'Interrupt' || !ticket || !summary(ticket)) continue;
        if (ticket.state === 'unsent') pending.push({file,ticket});
        else if (event === 'UserPromptSubmit' && typeof prompt === 'string' &&
          hasCompletion({type:'userMessage',content:[{type:'text',text:prompt}]}, ticket.id)) confirmed.push(ticket.id);
        continue;
      }
      if (ticket?.state !== 'pending' || !summary(ticket)) continue;
      if (ticket.expectedTurn && ticket.expectedTurn !== turn) finish(file, ticket, 'released');
      else pending.push({file,ticket});
    }
    if (event === 'Interrupt') {
      fs.rmSync(active, {force:true});
      for (const {file,ticket} of pending) finish(file, ticket, 'released');
      return;
    }
    if (pending.length) {
      const text = pending.map(({ticket}) => summary(ticket)).join('\n');
      // If the hook dies during stdout delivery the worker cannot safely resend.
      for (const {file,ticket} of pending) save(file, {...ticket, state:'claimed'});
      try {
        write(event === 'Stop' ? {decision:'block', reason:text}
          : {hookSpecificOutput:{hookEventName:event, additionalContext:text}});
      } catch (error) {
        // A closed output pipe rejected the write. Leave unsent results
        // available to the next hook and let live workers handle delivery.
        if (error.code === 'EPIPE') {
          for (const {file,ticket} of pending) {
            if (ticket.state === 'unsent') save(file,ticket);
            else finish(file,ticket,'released');
          }
        }
        throw error;
      }
      for (const {file,ticket} of pending) {
        if (ticket.status !== 'running') confirmed.push(ticket.id);
        if (ticket.state !== 'unsent') finish(file, {...ticket, turnId:turn}, 'received');
      }
    } else if (event === 'Stop') fs.rmSync(active, {force:true});
    if (confirmed.length) {
      const turns = completionTurns(chat);
      for (const id of confirmed) turns[id] = turn;
      save(path.join(dir,'completions.json'), turns);
      for (const id of confirmed) fs.rmSync(path.join(dir, id + '.delivery'), {force:true});
    }
  });
}

// The acknowledgement connection carries no data. The worker checks its private
// ticket under the chat lock before deciding whether it may send anything else.
function finish(file, ticket, state) {
  save(file, {...ticket, state});
  const socket = net.connect({host:'127.0.0.1', port:ticket.port});
  socket.on('connect', () => socket.end());
  socket.on('error', () => {});
  socket.setTimeout(500, () => socket.destroy());
}

export async function offerNotice(task, { timeout = 60_000, kind = 'done', signal, includeAlert, tryDirect } = {}) {
  const dir = mailbox(task.notify_thread);
  if (!dir || task.remote || !fs.existsSync(path.join(dir, 'turn.json'))) return { state: 'fallback' };
  // Snapshot the event before awaiting the hook. The command can finish meanwhile.
  const event = kind === 'done'
    ? { id: task.id, status: task.status, code: task.code, batchResult: task.batchResult, includeAlert }
    : { id: task.id, status: 'running' };
  if (kind === 'batch') event.failedIndex = Number(task.first_failure);
  if (kind === 'reminder') event.seconds = task.warn_after;
  if (!summary(event)) return { state: 'fallback' };
  if (signal?.aborted) return { state: 'superseded' };
  const active = path.join(dir, 'turn.json'), file = path.join(dir, task.id + '.json');
  let offered = false, server, timer, waiting = true, expectedTurn, wake, direct;
  try {
    const changed = new Promise(resolve => { wake = resolve; });
    signal?.addEventListener('abort', wake, { once:true });
    server = net.createServer(socket => {
      socket.destroy();
      if (offered && ['released','received'].includes(optional(file)?.state)) wake();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    server.on('error', wake);
    const lock = path.join(dir, 'lock');
    await withFileLock(lock, () => {
      const owner = optional(active);
      if (!owner || signal?.aborted) return;
      // A newly launched fast command may finish before its first tool hook.
      // Allow a short handoff when hook availability is still unconfirmed.
      if (owner.expected) timeout = Math.min(timeout, 3000);
      expectedTurn = owner.expected || owner.turn || owner;
      save(file, {...event, expectedTurn, state:'pending', port:server.address().port});
      offered = true;
    });
    if (!offered) return { state: signal?.aborted ? 'superseded' : 'fallback' };

    // If the chat is still busy after the grace period, try its live
    // connection. Do not withdraw the hook ticket merely because a socket
    // is missing. Check ownership again immediately before sending.
    async function reserve(turn) {
      return withFileLock(lock, () => {
        const ticket = optional(file);
        if (!waiting || turn !== expectedTurn || ticket?.state !== 'pending' ||
            optional(active)?.turn !== turn) return false;
        save(file, {...ticket, state:'sending'});
        return true;
      });
    }
    async function checkOwner() {
      try {
        // A hook can finish even if its acknowledgement socket was lost.
        if (optional(file)?.state !== 'pending') return wake();
        const owner = optional(active);
        if (process.env.CODEX_APP_TOOLS_PIPE_PATH && owner?.turn === expectedTurn && owner.started &&
            identity(owner.pid) === owner.started && await latestOpenTurn(task) === expectedTurn) {
          if (waiting && tryDirect) {
            const outcome = await tryDirect(summary(event), reserve);
            if (outcome.state !== 'fallback') {
              direct = outcome;
              return wake();
            }
            if (optional(file)?.state !== 'pending') return wake();
          }
          if (waiting) timer = setTimeout(checkOwner, timeout);
          return;
        }
      } catch { /* When the owning turn cannot be confirmed, use normal delivery. */ }
      wake();
    }
    timer = setTimeout(checkOwner, timeout);
    await changed;
    waiting = false;
    return await withFileLock(lock, () => {
      const ticket = optional(file);
      fs.rmSync(file, {force:true});
      if (direct) return direct;
      if (ticket?.state === 'sending') return {state:'unknown'};
      if (ticket?.state === 'pending' || ticket?.state === 'released')
        return { state: signal?.aborted ? 'superseded' : 'fallback' };
      return ticket?.state === 'received' ? { state: 'received', turnId: ticket.turnId } : { state: 'unknown' };
    });
  } catch {
    return { state: offered ? 'unknown' : 'fallback' };
  } finally {
    signal?.removeEventListener('abort', wake);
    waiting = false;
    clearTimeout(timer);
    if (server?.listening) server.close();
  }
}
