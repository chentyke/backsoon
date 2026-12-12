import fs from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { identity, optional, save, taskId, withFileLock } from './store.js';
import { msg } from './locale.js';
import { openAppServer, turnFinished } from './rpc.js';

export const receiverEvents = ['UserPromptSubmit', 'PostToolUse', 'Stop', 'Interrupt'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const outcomes = new Set(['succeeded', 'failed', 'exited', 'stopped', 'interrupted']);
const profile = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function mailbox(chat) {
  if (!uuid.test(chat)) return null;
  return path.join(profile(), 'backsoon-receivers', chat.toLowerCase());
}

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
      const turn = await latestOpenTurn(task);
      const owner = optional(active);
      if (turn && owner?.turn !== turn && owner !== turn && owner?.expected !== turn)
        save(active, { expected: turn });
      return Boolean(turn && owner?.turn === turn && owner.started && identity(owner.pid) === owner.started);
    });
  } catch {
    // Direct delivery and Desktop's queue are still available to the worker.
  }
}

// A waiting chat may be in a different project. Keep only the IDs here.
export function completionTurns(chat) {
  const dir = mailbox(chat);
  return dir ? optional(path.join(dir, 'completions.json')) ?? {} : {};
}

export async function recordCompletion(chat, id, turnId) {
  const dir = mailbox(chat);
  if (!dir || !taskId.test(id) || !turnId) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await withFileLock(path.join(dir, 'lock'), () => {
    const turns = completionTurns(chat);
    turns[id] = turnId;
    save(path.join(dir, 'completions.json'), turns);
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
  const code = Number.isSafeInteger(ticket.code) ? ', exit code ' + ticket.code : '';
  const counts = ticket.batchResult;
  const batch = counts && [counts.total, counts.passed, counts.failed].every(Number.isSafeInteger)
    ? '\n' + msg('batchSummary', counts) : '';
  const logs = ticket.includeAlert ? '\n' + inspect : ticket.status === 'failed' ? '\nbacksoon logs ' + ticket.id : '';
  return '[BackSoon ' + ticket.id + ' done] ' + ticket.status + code + batch + logs;
}

export async function receive({session_id: chat, turn_id: turn, hook_event_name: event},
  write = value => fs.writeSync(1, JSON.stringify(value) + '\n')) {
  const dir = mailbox(chat);
  if (!dir || !uuid.test(turn) || !receiverEvents.includes(event)) return;
  if (event === 'UserPromptSubmit') fs.mkdirSync(dir, {recursive:true, mode:0o700});
  else if (!fs.existsSync(dir)) return;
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
    const pending = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{12}\.json$/.test(name)) continue;
      const file = path.join(dir, name), ticket = optional(file);
      if (ticket?.state !== 'pending' || !summary(ticket)) continue;
      if (ticket.expectedTurn && ticket.expectedTurn !== turn) finish(file, ticket, 'released');
      else pending.push({file,ticket});
    }
    if (event === 'Interrupt') {
      fs.rmSync(active, {force:true});
      for (const {file,ticket} of pending) finish(file, ticket, 'released');
      return;
    }
    if (!pending.length) {
      if (event === 'Stop') fs.rmSync(active, {force:true});
      return;
    }
    const text = pending.map(({ticket}) => summary(ticket)).join('\n');
    // If the hook dies during stdout delivery the worker cannot safely resend.
    for (const {file,ticket} of pending) save(file, {...ticket, state:'claimed'});
    write(event === 'Stop' ? {decision:'block', reason:text}
      : {hookSpecificOutput:{hookEventName:event, additionalContext:text}});
    for (const {file,ticket} of pending) finish(file, {...ticket, turnId:turn}, 'received');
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

export async function offerNotice(task, { timeout = 60_000, kind = 'done', signal, includeAlert } = {}) {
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
  let offered = false, server, timer, waiting = true, expectedTurn, wake;
  try {
    const changed = new Promise(resolve => { wake = resolve; });
    signal?.addEventListener('abort', wake, { once:true });
    server = net.createServer(socket => {
      socket.destroy();
      if (offered && optional(file)?.state !== 'pending') wake();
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

    async function checkOwner() {
      try {
        const owner = optional(active);
        if (process.env.CODEX_APP_TOOLS_PIPE_PATH && owner?.turn === expectedTurn && owner.started &&
            identity(owner.pid) === owner.started && await latestOpenTurn(task) === expectedTurn) {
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
