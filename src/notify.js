import { msg } from './locale.js';
import { offerNotice, recordCompletion, rememberNotice } from './receiver.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { noticeTurn, usesDesktopQueue } from './receipt.js';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { Rpc, Rejected } from './rpc.js';
import { codexCommand, queueOptions } from './codex.js';
import { save, now, optional, withFileLock } from './store.js';

const exec = promisify(execFile);
function socketPath(address) {
  return address.slice(7) || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    'app-server-control/app-server-control.sock');
}

function endpoint(address) {
  return address.startsWith('unix://') ? 'ws+unix://' + socketPath(address) + ':/' : address;
}

function connectRpc(address, timeout) {
  const socket = new WebSocket(endpoint(address || 'unix://'), { handshakeTimeout: timeout });
  const api = new Rpc(msg => socket.send(JSON.stringify(msg)));
  socket.on('error', error => api.close(error));
  socket.on('close', () => api.close());
  socket.on('message', data => api.receive(data.toString()));
  return { socket, api };
}

// A handshake checks current reachability without waking or changing the chat.
// Waking an idle chat also needs a CLI whose queue command accepts --resume.
export async function checkNoticeAccess(task) {
  if (task.notify === 'off' || (task.notify === 'queue' && !task.remote)) return null;
  let socket;
  try {
    socket = new WebSocket(endpoint(task.remote || 'unix://'), { handshakeTimeout: 1000 });
    await once(socket, 'open');
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(error.code)) return 'noticePermission';
    return task.notify === 'queue' ? 'queueUnavailable' : 'wakeUnavailable';
  } finally {
    socket?.terminate();
  }
  if (task.notify !== 'queue' && !usesDesktopQueue(task) && (await queueOptions(task.codex || codexCommand()))?.resume === false)
    return 'resumeUnsupported';
  return null;
}

function refused(error) {
  if (!(error instanceof Rejected)) return false;
  if ([-32601, -32602].includes(error.code)) return true;
  if (error.code !== -32600) return false;
  const blocked = error.info?.activeTurnNotSteerable;
  if (blocked) return error.method === 'turn/steer' && ['compact', 'review'].includes(blocked.turnKind);
  return /no active turn|not loaded|\bturn\b.*(?:mismatch|not found)|\bexpected (?:active )?turn\b|not supported/i.test(error.message);
}

// A completion for an idle chat that the connected service has loaded starts a
// turn there, so the result is confirmed by the turn ID it returns.
export async function steer(thread, message, remote = 'unix://', startIdle = false, reserve) {
  let socket, attempt;
  try {
    let api;
    ({ socket, api } = connectRpc(remote, 3000));
    await once(socket, 'open');
    const deadline = Date.now() + 6000;
    await api.initialize(deadline);
    const info = await api.call('thread/read', { threadId: thread }, deadline);
    const state = info.thread.status.type;
    const input = [{ type: 'text', text: message }];
    if (startIdle && state === 'idle') {
      attempt = {clientId:randomUUID()};
      const result = await api.call('turn/start', { threadId: thread, input, clientUserMessageId: attempt.clientId }, deadline);
      return result.turn?.id ? {state:'resumed', turnId:result.turn.id} : {state:'unknown', detail:msg('partialAck'), attempt};
    }
    if (state !== 'active')
      return {state:'fallback', detail:state === 'notLoaded' ? msg('chatUnloaded') : msg('inactiveChat')};
    const { data } = await api.call(
      'thread/turns/list',
      { threadId: thread, itemsView: 'notLoaded', limit: 1, sortDirection: 'desc' },
      deadline,
    );
    if (data[0]?.status !== 'inProgress' || !data[0].id) return {state:'fallback', detail:msg('noTurn')};
    const turn = data[0].id;
    if (reserve && !await reserve(turn)) return {state:'fallback', detail:msg('noTurn')};
    attempt = {clientId:randomUUID(), turnId:turn};
    const result = await api.call(
      'turn/steer',
      {
        threadId: thread,
        expectedTurnId: turn,
        clientUserMessageId: attempt.clientId,
        input,
      },
      deadline,
    );
    return result.turnId === turn
      ? {state:'steered', turnId:turn}
      : {state:'unknown', detail:msg('wrongTurn'), attempt};
  } catch (e) {
    const detail = e.message.slice(0, 400);
    if (!attempt) return {state:'fallback', detail};
    return refused(e) ? {state:'refused', detail} : {state:'unknown', detail, attempt};
  } finally {
    socket?.terminate();
  }
}
// A resolved result is { state, detail?, turnId?, resumed?, retryable? }.
// `resumed` is false when Codex accepted the message but nothing started the
// idle chat, so it waits in the chat's queue. Resending would deliver it twice.
async function queue(task, message) {
  const command = task.codex || codexCommand();
  const wake = task.notify !== 'queue';
  const resume = wake && (await queueOptions(command))?.resume !== false;
  const args = ['queue'];
  if (resume) args.push('--resume');
  args.push('--thread', task.notify_thread, '--message', message);
  if (task.remote) args.push('--remote', task.remote);
  let output;
  try {
    const { stdout, stderr } = await exec(command, args, { timeout: 20000, killSignal: 'SIGKILL' });
    output = (stdout + '\n' + stderr).trim();
  } catch (e) {
    if (e.killed || e.signal || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
        /^Queued message \S+ for thread /im.test((e.stdout || '') + '\n' + (e.stderr || '')))
      return { state: 'unknown', detail: msg('partialAck') };
    // A rejected command line, a missing CLI or no connection means nothing was queued.
    const retryable = ['ENOENT', 'EACCES', 'EPERM'].includes(e.code) ||
      /^Error: failed to connect to (?:remote |local )?app server|^error: (?:unexpected argument|unrecognized subcommand)/im.test(e.stderr || '');
    return {
      state: 'failed',
      detail: ((e.stdout || '') + '\n' + (e.stderr || '')).trim().slice(-1200) || msg('codexError', { code: e.code }),
      retryable,
    };
  }
  if (!wake) return { state: 'queued' };
  const wakeWarning = /warn[^\n]*(?:resum|wake)|(?:resum|wake)[^\n]*(?:fail|unable)|could not resume/i.test(output);
  if (resume && !wakeWarning) return { state: 'queued' };
  // A local chat's history settles this later; a remote one cannot be read here.
  const detail = resume ? output.slice(-1200) : msg('resumeMissing', { cli: command });
  return task.remote ? { state: 'queued', resumed: false, detail } : { state: 'queued', detail };
}
// Delivers one message the way the default `steer` mode does: into the active
// turn when there is one, otherwise queued with a request to resume the chat.
export async function sendToChat(thread, message, remote = null) {
  const {state, detail} = await steer(thread, message, remote || undefined);
  if (state !== 'fallback' && state !== 'refused') return { state, detail:detail || '' };
  const result = await queue({ notify: 'resume', notify_thread: thread, remote }, message);
  return { state: result.state, detail: result.detail || '' };
}

// A service may have reconnected while we waited for a queue receipt.
// Only its already-loaded idle chat can consume the existing submission.
// Never send a copy, load another session or jump over the user's input.
async function startQueued(threadId, message) {
  let socket;
  try {
    let api;
    ({ socket, api } = connectRpc('unix://', 1500));
    await once(socket, 'open');
    const deadline = Date.now() + 4000;
    await api.initialize(deadline, {experimentalApi:true});
    const {thread} = await api.call('thread/read', {threadId}, deadline);
    if (thread.status.type !== 'idle') return;
    const {data} = await api.call('thread/queue/list', {threadId, limit:1}, deadline);
    const first = data[0];
    if (!first?.id || first.input?.length !== 1 || first.input[0]?.type !== 'text' ||
        first.input[0].text !== message) return;
    const {turn} = await api.call('thread/queue/start', {threadId, queuedSubmissionId:first.id}, deadline);
    return turn?.id;
  } catch {
    // A later prompt hook can confirm receipt even if this connection failed.
  } finally {
    socket?.terminate();
  }
}

async function deliver(file, task, message, issues, options) {
  const finished = options.kind === 'done';
  const local = finished && !task.remote && ['steer','resume'].includes(task.notify);
  let result, attempt;
  if (task.notify === 'steer') {
    const tryDirect = local ? (text, reserve) => steer(task.notify_thread, text, 'unix://', false, reserve) : null;
    const offer = await offerNotice(task, { ...options, tryDirect });
    if (offer.state === 'superseded') return { state: 'superseded', issues };
    if (offer.state === 'unknown' && !offer.detail) offer.detail = msg('partialAck');
    // Keep request IDs private until history confirms the receiving turn.
    ({attempt, ...result} = offer.state === 'fallback'
      ? await steer(task.notify_thread, message, task.remote, finished)
      : offer);
  }
  if (!result || result.state === 'fallback' || result.state === 'refused') {
    const reason = result?.detail;
    if (local) await rememberNotice(task, 'watching').catch(() => {});
    const target = usesDesktopQueue(task) ? { ...task, notify: 'queue' } : task;
    result = await queue(target, message);
    // A rejected connection means no message was accepted. Never repeat a
    // request on a lost acknowledgement or after the queue accepted it.
    if (local) {
      for (const delay of [250, 1000]) {
        if (!result.retryable) break;
        await sleep(delay);
        result = await queue(target, message);
      }
    }
    if (reason) result.detail = [msg('queueFallback', { reason }), result.detail].filter(Boolean).join('\n');
  }
  if (local && ['queued','unknown'].includes(result.state)) {
    const queued = result.state === 'queued';
    if (!queued && !attempt) await rememberNotice(task, 'watching').catch(() => {});
    save(file, { ...result, time: now(), issues: issues + Number(!queued) });
    let turnId = await noticeTurn(task.codex || codexCommand(), task, attempt);
    if (!turnId && queued && usesDesktopQueue(task)) turnId = await startQueued(task.notify_thread, message);
    if (turnId) result = {state:queued ? 'resumed' : 'received', turnId};
    else if (queued) result.resumed = false;
  }
  if (local && result.retryable) await rememberNotice(task, 'unsent').catch(() => {});
  const { retryable, ...outcome } = result;
  const issue = ['failed', 'unknown'].includes(result.state) || result.resumed === false;
  const notice = { ...outcome, time: now(), issues: issues + Number(issue) };
  if (!finished) notice.kind = options.kind;
  if (finished && notice.turnId && !task.remote) {
    try {
      await recordCompletion(task.notify_thread, task.id, notice.turnId);
    } catch (error) {
      // The chat already accepted it. A local recording failure must never trigger another send.
      notice.issues++;
      notice.detail = error.message;
    }
  }
  if (finished && retryable) notice.retryMessage = message;
  save(file, notice);
  return notice;
}

export async function retryNotice(dir, task) {
  const file = path.join(dir, 'notice.json');
  return withFileLock(path.join(dir, 'notice.lock'), async () => {
    const notice = optional(file);
    if (!task.ended || notice?.state !== 'failed' || !notice.retryMessage)
      throw Error(msg('noRetryNotice'));
    if (await rememberNotice(task, 'retry')) throw Error(msg('noRetryNotice'));
    // If this process dies during delivery, another caller must not send a duplicate.
    save(file, { state: 'unknown', detail: msg('partialAck'), time: now(), issues: notice.issues });
    return deliver(file, task, notice.retryMessage, notice.issues, { kind: 'done' });
  });
}

export class Notifications {
  constructor(dir, task, onNotice) {
    this.file = path.join(dir, 'notice.json');
    this.task = task;
    this.onNotice = onNotice;
    this.pending = [];
    this.issues = 0;
    this.progress = new AbortController();
    this.chain = Promise.resolve();
    this.count = 0;
  }
  match(line) {
    this.onNotice?.();
    this.count++;
    this.pending.push(line.slice(0, 500));
    if (this.pending.length > 4) this.pending.shift();
    // While Codex is slow, retain one count and the latest four lines.
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.chain.then(() => this.flush());
      }, 500);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.count) return;
    const content = msg('matches', { count: this.count, lines: this.pending.join('\n') });
    this.pending = [];
    this.count = 0;
    this.enqueue(content, 'match');
  }
  enqueue(content, kind) {
    this.chain = this.chain.then(async () => {
      const task = this.task;
      const finished = kind === 'done';
      const message = '[BackSoon ' + task.id + (finished ? ' done] ' : '] ') + task.name + '\n' + content;
      const notice = await deliver(this.file, task, message, this.issues, {
        kind, signal: finished ? undefined : this.progress.signal, includeAlert: this.includeAlert,
      });
      if (notice.state === 'superseded' && (kind === 'match' || kind === 'alert'))
        this.includeAlert = true;
      this.issues = notice.issues;
    });
  }
  send(content, kind = 'alert') {
    this.onNotice?.();
    // Release an unread hook alert so the next hook gets the result without
    // waiting for a second tool call. Keep a hint for user-defined conditions.
    if (kind === 'done') this.progress.abort();
    this.flush();
    this.enqueue(content, kind);
    return this.chain;
  }
}
