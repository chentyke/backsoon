import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { msg } from './locale.js';
import { formatCommand } from './task.js';

export function batchCommands(argv) {
  const commands = [[]];
  for (const arg of argv) {
    if (arg === ':::') commands.push([]);
    else commands.at(-1).push(arg);
  }
  if (commands.length < 2 || commands.length > 256 || commands.some(args => !args[0]))
    throw Error(msg('badBatch'));
  return commands;
}

async function copyLines(stream, label) {
  // Keep long, unterminated lines flowing to the same bounded log as a single job.
  const write = async line => {
    if (line && !process.stdout.write(label + line + '\n')) await once(process.stdout, 'drain');
  };
  let pending = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const lines = (pending + chunk).split(/[\r\n]/);
    pending = lines.pop();
    for (const line of lines) await write(line);
    while (pending.length >= 8192 - label.length) {
      await write(pending.slice(0, 8192 - label.length));
      pending = pending.slice(8192 - label.length);
    }
  }
  await write(pending);
}

// The worker owns this process group, including every command and its children.
export async function runBatch(commands) {
  let failed = false;
  await Promise.all(commands.map(async (argv, index) => {
    const id = String(index + 1);
    const label = '[' + id + '] ';
    const name = label + formatCommand(argv).slice(0, 120);
    const report = (state, code) => process.send({ id, kind: 'command', name, state, code });
    report('running');
    let code = null;
    try {
      const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
      const [[exit, signal]] = await Promise.all([
        once(child, 'close'), copyLines(child.stdout, label), copyLines(child.stderr, label),
      ]);
      code = exit;
      if (signal) console.log(label + signal);
    } catch (error) {
      console.log(label + error.message);
    }
    if (code !== 0) {
      failed = true;
      if (code != null) console.log(label + msg('failed') + msg('noticeExit', { code }));
    }
    report(code === 0 ? 'succeeded' : 'failed', code);
  }));
  return failed ? 1 : 0;
}
