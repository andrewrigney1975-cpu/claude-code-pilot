# Claude Code Scheduler

A VS Code extension that collects a prompt plus Claude Code options (model, effort/performance level, permission mode, session actions) and a timer. When the timer expires it applies the options, injects the prompt into Claude Code, and submits it.

## How it works

On expiry, depending on the delivery target:

- **New Claude Code terminal** — opens an integrated terminal in your workspace root and runs, e.g.:

  ```
  claude --model opus --effort high --permission-mode acceptEdits 'your prompt here'
  ```

  Passing the prompt as an argument means Claude Code starts working on it immediately — that is the submission.

- **Existing Claude Code terminal** — finds a terminal whose name contains "claude" (falls back to the active terminal), sends `/model <model>` and `/effort <level>` slash commands to update the running session, then sends the prompt. Each `sendText` ends with a newline, which submits it. Permission mode can't be changed inside a running session from outside, so that option only applies to new sessions.

## Features

- Prompt textarea, model picker (sonnet / opus / haiku / opusplan / session default)
- Performance level via `--effort` (low → xhigh)
- Permission mode: Manual, acceptEdits, plan, dontAsk
- Optional `-c` (continue last conversation) and `-p` (headless print mode)
- Timer as a delay (minutes/seconds) or a wall-clock time (rolls to tomorrow if past)
- Live countdown in the sidebar and in the status bar; Run Now and Cancel
- Last-used settings are remembered per workspace

## Install / run

1. Copy the folder somewhere, then either:
   - **Dev mode:** open the folder in VS Code and press `F5` (Run Extension), or
   - **Package:** `npm install -g @vscode/vsce && vsce package`, then install the `.vsix` via *Extensions → ⋯ → Install from VSIX*.
2. Click the clock icon in the Activity Bar to open the Claude Scheduler panel.
3. Requires the Claude Code CLI (`claude`) on your PATH.

## Notes and caveats

- The timer lives in the VS Code extension host: the window must stay open for it to fire. For fully unattended runs, prefer headless mode (`-p`) so the session ends cleanly.
- An unattended session in Manual mode will just sit waiting for approvals; `acceptEdits` or `plan` are the practical choices. Modes that skip prompts entirely (`bypassPermissions`) are intentionally not offered here — if you need that, configure it deliberately in Claude Code itself and understand the risks.
- Shell quoting handles PowerShell and POSIX shells; multi-line prompts are supported for new sessions and flattened to one line for existing sessions.
