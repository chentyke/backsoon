import { msg } from './locale.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { openAppServer, Rejected, turnFinished } from './rpc.js';
import { completionTurns, hasCompletion } from './receiver.js';

async function* pages(call, method, params) {
  let cursor;
  do {
    const page = await call(method, cursor ? { ...params, cursor } : params);
    yield* page.data;
    cursor = page.nextCursor;
  } while (cursor);
}
export class Watch {
  constructor(config) {
    this.config = config;
    this.first = true;
    this.unmatched = new Map();
  }
  async result(call, turn, newer, confirmed = false) {
    if (!turnFinished(turn, newer)) return null;
    const { chat, after_task: id, final_line: marker } = this.config;
    let text,
      matched = !id || confirmed;
    for await (const { item } of pages(call, 'thread/items/list', {
      threadId: chat,
      turnId: turn.id,
      sortDirection: 'desc',
      limit: 16,
      deferOutput: {},
    })) {
      if (
        text === undefined &&
        item.type === 'agentMessage' &&
        (item.phase == null || item.phase === 'final_answer')
      )
        text = item.text.trim();
      if (!matched && hasCompletion(item, id)) matched = true;
      if (matched && text !== undefined) break;
    }
    if (!matched && id === '*') this.unmatched.set(turn.id, turn);
    if (!matched || (marker && turn.status === 'completed' && text?.split(/\r?\n/).at(-1) !== marker)) return null;
    return [turn, text || ''];
  }
  async check(call) {
    const { chat, after_task: id } = this.config;
    const receipts = id ? completionTurns(chat) : {};
    const target = receipts[id];
    const confirmed = new Set(id === '*' ? Object.values(receipts) : []);
    // The worker can acknowledge a hook just after we saw the completed turn.
    for (const [key, turn] of this.unmatched) {
      if (confirmed.has(key)) return this.result(call, turn, true, true);
    }
    const history = this.first && id && id !== '*';
    const recent = [];
    for await (const turn of pages(call, 'thread/turns/list', {
      threadId: chat,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      limit: 16,
    })) {
      if (target) {
        if (turn.id === target) return this.result(call, turn, recent.length > 0, true);
        if (!recent.length) recent.push(turn);
        continue;
      }
      if (turn.id === this.anchor) {
        if (!this.anchorFinished) recent.push(turn);
        break;
      }
      if (history) {
        const result = await this.result(call, turn, recent.length > 0);
        if (result) return result;
        if (!recent.length) recent.push(turn);
      } else {
        recent.push(turn);
        if (this.first) break;
      }
    }
    if (target) return null;
    if (!history) {
      for (let i = recent.length - 1; i >= 0; i--) {
        const result = await this.result(call, recent[i], i > 0, confirmed.has(recent[i].id));
        if (result) return result;
      }
    }
    if (recent.length) {
      this.anchor = recent[0].id;
      this.anchorFinished = turnFinished(recent[0]);
    }
    this.first = false;
    return null;
  }
}
export function chatLabel(id, chats = [id]) {
  const label = value => value.slice(0, 8) + '…' + value.slice(-8);
  return chats.some(other => other !== id && label(other) === label(id)) ? id : label(id);
}

export async function waitChat(config) {
  const watch = new Watch(config);
  const end = config.timeout ? Date.now() + config.timeout * 1000 : Infinity;
  let failures = 0, name = chatLabel(config.chat, config.chats), lastInfo = 0;
  const report = state => process.send?.({ id: config.chat, kind: 'chat', name, state });
  report('running');
  console.log(msg('awaitReply', { chat: config.chat }));
  while (Date.now() < end) {
    const { api, close } = openAppServer(config.codex);
    try {
      await api.initialize(end);
      while (Date.now() < end) {
        if (Date.now() - lastInfo >= 10000 && process.send) {
          lastInfo = Date.now();
          try {
            const { thread } = await api.call('thread/read', { threadId: config.chat }, Math.min(end, Date.now() + 2000));
            if (thread) {
              name = thread.name || name;
              const flags = thread.status?.activeFlags ?? [];
              report(flags.includes('waitingOnUserInput') || flags.includes('waitingOnApproval') ? 'needsInput' : 'running');
            }
          } catch { /* The turn history can still be available. */ }
        }
        let result;
        try {
          result = await watch.check((method, params) => api.call(method, params, end));
        } catch (e) {
          // A new chat has no turn history until its first prompt is saved.
          const missingHistory = /thread (?:not loaded|not found)|no rollout|not (?:yet )?materialized|list_turns is not supported yet/i;
          if (!(e instanceof Rejected) || e.method !== 'thread/turns/list' || !missingHistory.test(e.message)) throw e;
        }
        failures = 0;
        if (result) {
          const [turn, reply] = result;
          const ok = turn.status === 'completed';
          const text = ok ? reply : turn.error?.message || turn.status;
          console.log(msg('chatTurn', { chat: config.chat, turn: turn.id }));
          if (text) console.log(text);
          console.log(
            msg('chatResult', {
              status: msg(turn.status === 'completed' ? 'succeeded' : turn.status),
              text: text.replace(/\s+/g, ' ').slice(0, 650) || msg('noReply'),
            }),
          );
          report(ok ? 'succeeded' : 'failed');
          return ok ? 0 : 1;
        }
        await sleep(Math.min(2000, Math.max(0, end - Date.now())));
      }
    } catch (e) {
      if (Date.now() >= end) break;
      if (e instanceof Rejected || ++failures >= 3) {
        report('failed');
        console.log(msg('chatReadError', { error: e.message }));
        return 1;
      }
    } finally {
      close();
    }
    await sleep(Math.min(1000, Math.max(0, end - Date.now())));
  }
  report('failed');
  console.log(msg('chatTimeout'));
  return 1;
}
