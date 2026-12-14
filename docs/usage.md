# Usage

[README](../README.md) / Usage / [简体中文](zh-CN/usage.md)

## Commands

Run these in the project that owns the task. A background task prints its ID to standard output. Codex can keep working on independent steps and handle results as they arrive. When only waiting remains, it ends the turn.

```sh
backsoon start --name "PR checks" -- gh pr checks 42 --watch --interval 30
backsoon start --match 'ERROR' -- tail -n 0 -F app.log
backsoon list
backsoon show TASK_ID
backsoon logs TASK_ID
backsoon stop TASK_ID
backsoon demo
```

`backsoon demo` starts a sample task: a simulated release check of about 40 seconds that shows progress, parallel jobs, a blocker and an estimate in the panel, then reports back like any other task. It changes nothing in the project. Outside a Codex chat it runs for the panel alone.

### Choose when to run in the background

Run commands you expect to finish within 10 seconds directly, including quick full builds, test suites and retries. Use recent comparable runs as a guide. Use `backsoon start` for known long jobs such as large downloads and CI waits.

When unsure, use `backsoon start --auto -- npm run lint`. If the command finishes within 10 seconds, the CLI prints up to 80 recent log lines, writes `[BackSoon ID done]` and the status to stderr, and returns the command's exit code. BackSoon keeps the task record but skips the panel and chat notification.

After 10 seconds the same process continues in the background and the CLI returns a task ID. An alert can switch it to the background sooner. It skips the wait if the last three comparable successful runs each took at least 10 seconds and the slowest took at most twice as long as the fastest.

### Report independent commands together

```sh
backsoon start --batch --name "Checks" -- npm run lint ::: npm run test:unit
```

Run quick groups directly. When the duration is uncertain, use `backsoon start --auto --batch` to give the group 10 seconds to finish inline.

Separate 2 to 256 independent commands with `:::`. They run in parallel in the same working directory under one ID. The panel shows each command, and log lines begin with its number. The first failure triggers an alert if another command is still running. When all commands finish, one summary reports the totals. The batch succeeds only if every command succeeds. Stopping the batch stops all of its commands. Use separate tasks for commands that depend on one another or need individual progress scripts.

Arguments after `--` go straight to the executable. Use `sh -c '…'` for pipes or other shell syntax. Use `--cwd` to choose the command's working directory. Stopping a command stops its process group. For a failed command whose intended outcome you have independently verified, use `backsoon resolve TASK_ID --reason "what I checked"`. The panel keeps the original exit code.

After a successful BackSoon build, run `backsoon start --after-success BUILD_ID -- INSTALL_COMMAND`. For quick installations or uncertain durations, use `backsoon start --auto --after-success BUILD_ID -- INSTALL_COMMAND`. Repeating the same follow-up from the same working directory returns the original installation's ID, including after it finishes. A different command is rejected. If the installation itself fails, check its result before explicitly retrying.

## Open the panel

`backsoon panel` prints a local URL. In Codex desktop the skill opens the panel beside the originating chat. Pass `--no-panel` at startup to skip this. Use `panel --chat CHAT_ID`, `panel --task TASK_ID` or `panel --all` for a specific view. The panel listens on loopback and uses port 47174 by default. Set `BACKSOON_PORT` before starting the service to choose another port. Closing the page leaves tasks running.

The version appears next to the BackSoon logo. The panel checks npm for a newer stable release when it opens and once an hour while open. Select the up arrow beside the version to install it and reload the same view. Running tasks continue. This works with a writable global npm installation or the standalone copy at `~/.local/share/backsoon/source` linked from `~/.local/bin/backsoon`. A source checkout only shows its version.

Panel updates and global npm installs with install scripts enabled refresh the BackSoon section of `AGENTS.md` if you previously enabled it. Keep personal instructions outside the two BackSoon markers. If you disabled npm scripts, run `backsoon setup --no-open` after upgrading. A missing or duplicated marker needs to be corrected before the section can be refreshed.

The list groups tasks into **Running** and **Finished** and shows each task once. Every row says what its task is doing: a bar and percentage when progress is measured, a moving bar when it is not, one dot per check for `gh` check runs, amber when the task waits or needs input, and the finish time once it ends.

Select a row and its window grows out of it, with the full command and a copy button, live output and details. In a narrow side panel the window rises from the bottom instead. Close it with Escape, the close button or a click outside, and it folds back into the row. The last check time shows when the worker observed the command. The last progress time changes when a reading changes. Animation is skipped when the system asks for reduced motion.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/window-dark.png">
  <img alt="Task window for a pull request check run" src="images/window-light.png">
</picture>

Direct `gh pr checks --watch` and `gh run watch RUN_ID` commands also read check states from the same repository at the watch interval. The window groups numbered shards and puts failures and requests for input first. A Playwright test run and its browser downloads keep separate readings. Node test summaries and Bazel action counts are recognized from output. Quiet Git transfers show elapsed time.

## Chat notifications

| Option | What happens |
| --- | --- |
| `--notify resume` | Queue the message and ask Codex to resume the originating chat. |
| `--notify steer` (default) | Deliver to the active turn or start a turn for the completion in the same idle chat. Queue the message if the service has not loaded the chat. |
| `--notify queue` | Queue the message for the chat to read later. |
| `--notify off` or `--no-notify` | Keep results in the local panel. |

A task started from inside the Codex sandbox could not reach Codex when it ends, so BackSoon refuses to start one there unless notifications are off. Nothing runs; Codex starts the same command again with escalated permissions.

The destination defaults to `CODEX_THREAD_ID`. Use `--thread CHAT_ID` to choose another chat or `--remote` to select the service that owns it. In the default mode, BackSoon offers each new alert or result to the turn active in the chat at that time. A trusted hook can deliver it when a tool returns or the turn tries to finish. After a minute, BackSoon also tries to reach that same active turn directly. If the connection is unavailable, the hook can still take the result when the tool finishes.

After upgrading, run `backsoon setup` and review the `PreToolUse` entry in Settings › Hooks. It matches only `clock.sleep`. For a sleep longer than 750 ms, the hook checks for live local tasks using default notifications in this chat, including tasks started in earlier turns. It waits up to 750 ms for a result. If work is still pending, it declines the sleep and asks the model to continue independent work or end the turn. The sleep request carries only a duration, so this also applies to other long timers in the same chat. Other chats, shell commands and normal tool calls are unaffected.

If a task finishes before the hook picks up a reminder or a batch failure alert, the hook delivers just the result. An unread output match or custom alert adds a hint to inspect the task and its logs. Hook messages omit command output and user-defined labels.

BackSoon uses the CLI that Codex desktop names in `CODEX_APP_RUNTIME_CLI_PATH` before any `codex` on `PATH`, and adds `--resume` only when its `queue` command accepts it. In Codex desktop, a queued completion goes into the chat’s queue without a resume request, because Desktop starts queued input for a chat it has open and a request would hand the chat to a separate daemon. For a local chat, BackSoon then reads the chat’s history for up to a minute. When a turn carrying the completion appears, `backsoon show TASK_ID` records `state: resumed` and the turn ID. Otherwise it records `state: queued` with `resumed: false`. An open chat can process queued input after its current turn ends. If the chat is closed, open it in Codex to let Desktop process its queue. The message is already in the chat’s queue, so BackSoon never sends it again. A disconnect after a direct send leaves delivery uncertain.

A failed command’s notice includes the last lines of output, the latest error line above them, and `backsoon logs TASK_ID` for the full log. If the local service denies access at startup, BackSoon prints the task ID and a warning. Follow the task with `backsoon show TASK_ID`. When the panel offers `backsoon retry-notice TASK_ID`, run it with permission to connect to send the original completion message. This leaves the command’s result intact. If delivery is uncertain, check the destination chat.

After a definite local connection failure, BackSoon retries twice. If the message still could not be sent, the next trusted hook in the original chat can deliver it. After the one-minute check, a reconnected service can start the existing queued notification only if it is first in line and the original chat is loaded and idle. The prompt hook can still confirm a late pickup in `backsoon show`. A closed app, disabled hooks or an unavailable service can delay delivery.

## Observe an existing process or chat

```sh
backsoon attach PID --name "Compilation"
backsoon wait-chat CHAT_ID --after-task --timeout 1800
backsoon wait-chat CHAT_ID OTHER_CHAT_ID --timeout 1800
backsoon wait-chat CHAT_ID --final-line "All checks complete"
```

Use the operating system PID for `attach`. Stopping the observer leaves the original process running. BackSoon identifies the original command and its working directory. When standard output or error already goes to a regular text file, it reads new lines for logs and progress. Terminal and pipe output stays with its original reader. The original exit code is available in the terminal that launched the command. An attached GitHub checks watcher can report each check directly, even when its output is in a pipe. Use a progress script to measure other quiet commands.

By default, `wait-chat` waits for the current turn in another local chat, or returns its most recent finished turn. With `--after-task`, it waits for the final reply to a task completion notification. Supply a task ID to find a particular result, including one already in the chat history. With `--final-line`, the last line of a successful reply must match the given text exactly. Choose one of these filters. The timeout is in seconds. Supply several chat IDs to wait for all of them under one task. Each chat has its own status.

You can start waiting before a new chat receives its first prompt. Use `--timeout SECONDS` to limit the wait.

When local delivery is confirmed, BackSoon saves the receiving turn ID in `notice.turnId` and maps the task ID to it under `$CODEX_HOME/backsoon-receivers/<chat>/completions.json`. This lets another project find the reply even when several completions reached the same turn through a hook. For queues without a confirmed turn ID, BackSoon looks for completion markers in the chat history.

## Task data

Task records and roughly the latest 2 MiB of logs per task live in `.backsoon/` under the current directory. Set `BACKSOON_HOME` to choose another location. Records include command arguments, paths, chat IDs and output. Chat notifications may include matching lines, the final output line, or a short log excerpt when a command fails. Check these before sharing logs or screenshots. The default task directory ignores its contents in Git. If you choose a custom directory, add it to your project's ignore rules.

## Progress and alerts

Progress scripts, estimates and alert options are described in [progress and alerts](progress.md).
