import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { Rpc } from '../../src/rpc.js';
import { setup, receiverCommand, receiverLabel } from '../../src/setup.js';
import { receiverEvents } from '../../src/receiver.js';
import { identity, optional } from '../../src/store.js';
import { until } from '../helpers.js';

// Only the model is scripted. The app server decides when hooks run, handles
// the native sleep tool and consumes queued input from the actual CLI.
function respond(res, id, duration) {
  const item = duration
    ? { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, namespace: 'clock',
        name: 'sleep', arguments: JSON.stringify({ duration_ms: duration }) }
    : { type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Done', annotations: [] }] };
  const response = { id: 'resp_' + id, model: 'gpt-6.3-astra', created_at: 1, object: 'response', output: [] };
  const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('response.created', { response: { ...response, status: 'in_progress' } });
  send('response.output_item.added', { item, output_index: 0 });
  send('response.output_item.done', { item, output_index: 0 });
  send('response.completed', { response: { ...response, status: 'completed', output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  res.end();
}

export async function desktop(t, { direct, answer, event }) {
  // Keep socket names short on macOS. Never inherit the user's profile,
  // credentials, model URL, current chat or notification settings.
  const home = fs.realpathSync(fs.mkdtempSync('/tmp/bs-wake-'));
  const cwd = path.join(home, 'project'), profile = path.join(home, 'profile');
  const env = {
    HOME: home, CODEX_HOME: profile, XDG_STATE_HOME: path.join(home, 'state'),
    BACKSOON_HOME: path.join(home, 'jobs'), BACKSOON_LANG: 'en',
    PATH: process.env.PATH, USER: process.env.USER, LANG: 'en_US.UTF-8',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const failed = Promise.withResolvers();
  const guard = promise => Promise.race([promise, failed.promise.then(error => { throw error; })]);
  let requests = 0, shutdown;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET') return res.end('{"data":[]}');
      assert.ok(req.url.endsWith('/responses'));
      let body = '';
      for await (const chunk of req) body += chunk;
      const index = ++requests;
      assert.ok(index <= 8, 'Unexpected model request loop');
      respond(res, index, await answer(JSON.parse(body), index));
    } catch (error) {
      failed.resolve(error);
      res.destroy();
    }
  });
  t.after(async () => {
    await shutdown?.();
    server.closeAllConnections();
    server.close();
    try {
      // A failed assertion can leave a detached worker waiting for a receipt
      // from the app server we just closed. Stop its command before removing
      // the isolated profile, and verify the worker's start time before signaling.
      const jobs = env.BACKSOON_HOME;
      for (const id of fs.existsSync(jobs) ? fs.readdirSync(jobs) : []) {
        const file = path.join(jobs, id, 'task.json');
        const task = optional(file);
        if (!task?.worker_start) continue;
        const alive = () => identity(task.worker_pid) === task.worker_start;
        if (!task.ended && alive()) {
          fs.writeFileSync(path.join(jobs, id, 'stop'), '');
          await until(() => !alive() || optional(file)?.ended);
        }
        if (!optional(path.join(jobs, id, 'notice.json'))?.turnId && alive())
          process.kill(task.worker_pid, 'SIGTERM');
        await until(() => !alive());
      }
    } finally {
      // A last write can race directory removal on macOS. The async remover
      // rescans on ENOTEMPTY and still rejects if the directory stays busy.
      await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 6 });
    }
  });
  fs.mkdirSync(cwd);
  await setup({ userHome: home, codexHome: profile, output: { write() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = path.join(profile, 'config.toml');
  fs.writeFileSync(config, `model = "gpt-6.3-astra"
model_provider = "local_test"
approval_policy = "never"
[model_providers.local_test]
name = "Scripted responses"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
[projects."${cwd}"]
trust_level = "trusted"
[analytics]
enabled = false
[features]
respect_system_proxy = false
sleep_tool = true
`);

  async function boot(unix) {
    const args = unix ? ['--listen', 'unix://'] : ['--stdio'];
    const child = spawn('codex', ['app-server', ...args], { cwd, env });
    const closed = once(child, 'close');
    let socket, lines, diagnostic = '';
    const rpc = new Rpc(msg => {
      if (socket) socket.send(JSON.stringify(msg));
      else child.stdin.write(JSON.stringify(msg) + '\n');
    });
    child.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-600); });
    child.stdin.on('error', error => rpc.close(error));
    child.on('error', error => rpc.close(error));
    child.on('close', () => rpc.close(Error('App server closed. ' + diagnostic)));
    shutdown = async () => {
      socket?.terminate();
      lines?.close();
      child.stdin.end();
      child.kill('SIGKILL');
      await closed;
    };
    function receive(line) {
      try {
        rpc.receive(line);
        const { method, params } = JSON.parse(line);
        if (method === 'error') throw Error(params.error.message);
        if (method) event(method, params);
      } catch (error) { failed.resolve(error); }
    }
    if (unix) {
      const file = path.join(profile, 'app-server-control', 'app-server-control.sock');
      await until(() => fs.existsSync(file), 'App server did not open a socket');
      socket = new WebSocket('ws+unix://' + file + ':/');
      socket.on('error', error => rpc.close(error));
      socket.on('message', data => receive(data.toString()));
      await once(socket, 'open');
    } else {
      lines = createInterface({ input: child.stdout });
      lines.on('line', receive);
    }
    await rpc.initialize(Date.now() + 10000, { experimentalApi: true });
    const call = (method, params) => guard(rpc.call(method, params));
    const { data } = await call('hooks/list', { cwds: [cwd] });
    const hooks = data[0].hooks.filter(h => h.statusMessage === receiverLabel);
    assert.equal(hooks.length, receiverEvents.length);
    return { call, hooks };
  }

  // Only trust the exact test command generated above in this fresh profile.
  const initial = await boot(false);
  await shutdown();
  for (const hook of initial.hooks) {
    assert.equal(hook.command, receiverCommand);
    fs.appendFileSync(config, '\n[hooks.state.' + JSON.stringify(hook.key) + ']\ntrusted_hash = ' +
      JSON.stringify(hook.currentHash) + '\n');
  }
  const { call, hooks } = await boot(direct);
  assert.ok(hooks.every(h => h.enabled && h.trustStatus === 'trusted'));
  return { call, guard, cwd, env };
}
