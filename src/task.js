const activeStates = new Set(['starting', 'running', 'stopping']);
const finishedActivityStates = new Set(['succeeded', 'failed', 'stopped', 'skipped']);

export function isActive(status) {
  return activeStates.has(status);
}

export function taskState(task) {
  return task.resolution ? 'resolved' : task.status;
}

// GitHub reports the overall run separately from individual jobs and the watcher.
export function workflowSummary({ status, resolution, workflow_conclusion: conclusion }, msg) {
  if (resolution || conclusion === undefined || status === 'stopped') return '';
  if (status === 'exited') return msg('workflowUnverified');
  if (!conclusion || (conclusion === 'success' && status !== 'succeeded')) return '';
  return msg('workflowConclusion', { conclusion });
}

export function resultSummary(task, msg) {
  const workflow = workflowSummary(task, msg);
  const state = workflow || msg(taskState(task));
  const code = task.code == null || (workflow && task.code === 0) ? '' : msg('noticeExit', { code: task.code });
  return { state, code };
}

export function commandResult(code, attached, stopping) {
  let status;
  if (stopping) status = 'stopped';
  else if (code !== 0) status = 'failed';
  else status = attached ? 'exited' : 'succeeded';
  return { status, code: attached ? null : code };
}

export function finishedCount(items) {
  return items.filter(item => finishedActivityStates.has(item.state)).length;
}

export function taskPercent(task) {
  const state = taskState(task);
  if (state === 'succeeded' || state === 'resolved') return 100;
  const items = task.activities || [];
  const counted = items.length && items.every(item => ['checks', 'chat', 'command'].includes(item.kind));
  // Checks may arrive independently of the log, even after its last percentage.
  const useActivities = task.progress_source === 'percent' && (counted || finishedCount(items) < items.length);
  if (!useActivities && Number.isFinite(task.percent) && task.percent >= 0 && task.percent <= 100)
    return task.percent;
  // A script's step counts describe individual jobs. Only its top-level
  // percent describes the entire run, even if it reports just one step.
  if (task.progress_script) return null;
  if (counted) return 100 * finishedCount(items) / items.length;
  if (items.length === 1) {
    const { done, total } = items[0];
    if (Number.isFinite(done) && Number.isFinite(total) && done >= 0 && done <= total && total > 0)
      return 100 * done / total;
  }
  return null;
}

// Match diagnostic words and exception names, avoiding flags and file names.
const diagnostic = /(?:^|[\s.:(\[])(?:[a-z0-9]*(?:error|exception)|fail(?:ed|ure)?|fatal|panic|assert(?:ion)?|traceback|denied|cannot|unable|not found|ENOENT)(?=[\s:,!\[\])]|\.?$)|错误|錯誤|失败|失敗|エラー|오류|실패/i;
const cleanCount = /\b(?:0|no) (?:errors?|failures?|failed)\b|\b(?:errors?|failures?|failed|fail)[:\s]+0\b/gi;
export function diagnosticIndex(line, firstFailure) {
  if (firstFailure && !line.startsWith('[' + firstFailure + '] ')) return -1;
  if (!diagnostic.test(line) || /^(?:\[\d+\] )?\s*(?:PASS(?:ED)?\b|ok \d+\b|[✓✔])/i.test(line)) return -1;
  // Preserve offsets when a clean count precedes a real error on the same line.
  return line.replace(cleanCount, text => ' '.repeat(text.length)).search(diagnostic);
}
export function failureExcerpt(lines, firstFailure) {
  const shown = 6;
  let cause = -1;
  const recent = lines.filter(line => line.trim()).map((line, index) => {
    const at = diagnosticIndex(line, firstFailure);
    if (at >= 0 && cause < 0) cause = index;
    // A compiler path can fill the entire excerpt before the error itself.
    if (line.length > 240 && at > 160)
      line = (firstFailure ? '[' + firstFailure + '] ' : '') + '…' + line.slice(at - 80);
    return line.slice(0, 240);
  });
  const end = recent.slice(-shown);
  if (cause < 0 || cause >= recent.length - shown) return end.join('\n');
  return [recent[cause], ...(cause < recent.length - shown - 1 ? ['…'] : []), ...end].join('\n');
}

export function formatCommand(argv) {
  return argv.map(arg => /^[\w./:@%+=,-]+$/.test(arg) ? arg :
    "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
}
