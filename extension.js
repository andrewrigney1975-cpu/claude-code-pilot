const vscode = require('vscode');

/**
 * Claude Code Pilot
 * ---------------------
 * Collects a prompt + Claude CLI options (model, effort/performance level,
 * permission mode, session actions) and a timer. When the timer expires it:
 *   1. Applies the chosen model / effort / permission-mode options
 *   2. Injects the prompt
 *   3. Triggers submission (the terminal newline submits the prompt)
 *
 * Two delivery targets:
 *  - "new"      → opens a fresh integrated terminal and runs:
 *                 claude --model X --effort Y --permission-mode Z [...] "prompt"
 *  - "existing" → reuses a running Claude Code terminal, updating options via
 *                 /model and /effort slash commands, then sends the prompt.
 */

let statusBarItem = null;
let ticker = null;          // 1s interval for countdown display
let timerHandle = null;     // setTimeout handle for firing
let scheduled = null;       // { config, fireAt }
let providerRef = null;     // webview provider for pushing state updates

const MEMENTO_KEY = 'claudeCodePilot.lastConfig';

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

function activate(context) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'claudeCodePilot.open';
  context.subscriptions.push(statusBarItem);

  providerRef = new SchedulerViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('claudeCodePilot.panel', providerRef)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeCodePilot.open', () =>
      vscode.commands.executeCommand('workbench.view.extension.claudeCodePilot')
    ),
    vscode.commands.registerCommand('claudeCodePilot.cancel', () => cancelTimer(true)),
    vscode.commands.registerCommand('claudeCodePilot.runNow', () => {
      if (scheduled) {
        fireNow();
      } else {
        vscode.window.showInformationMessage('Claude Code Pilot: nothing is scheduled.');
      }
    })
  );
}

function deactivate() {
  cancelTimer(false);
}

// ---------------------------------------------------------------------------
// Timer lifecycle
// ---------------------------------------------------------------------------

function startTimer(config, context) {
  cancelTimer(false); // replace any existing schedule

  let delayMs;
  if (config.timerMode === 'at' && config.atTime) {
    const [h, m] = config.atTime.split(':').map(Number);
    const now = new Date();
    const target = new Date(now);
    target.setHours(h, m, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1); // next occurrence
    delayMs = target.getTime() - now.getTime();
  } else {
    delayMs = (Number(config.minutes || 0) * 60 + Number(config.seconds || 0)) * 1000;
  }

  if (!delayMs || delayMs < 1000) {
    vscode.window.showWarningMessage('Claude Code Pilot: set a delay of at least 1 second.');
    return;
  }

  context.workspaceState.update(MEMENTO_KEY, config);

  scheduled = { config, fireAt: Date.now() + delayMs };
  timerHandle = setTimeout(fireNow, delayMs);
  ticker = setInterval(updateCountdownUI, 1000);
  updateCountdownUI();
  vscode.window.showInformationMessage(
    `Claude Code Pilot: prompt scheduled — fires in ${formatMs(delayMs)}.`
  );
}

function cancelTimer(notify) {
  if (timerHandle) clearTimeout(timerHandle);
  if (ticker) clearInterval(ticker);
  timerHandle = null;
  ticker = null;
  const had = !!scheduled;
  scheduled = null;
  statusBarItem?.hide();
  pushStateToWebview();
  if (notify && had) vscode.window.showInformationMessage('Claude Code Pilot: timer cancelled.');
}

function fireNow() {
  const cfg = scheduled?.config;
  cancelTimer(false);
  if (cfg) deliver(cfg);
}

function updateCountdownUI() {
  if (!scheduled) return;
  const remaining = Math.max(0, scheduled.fireAt - Date.now());
  statusBarItem.text = `$(clock) Claude in ${formatMs(remaining)}`;
  statusBarItem.tooltip = 'Claude Code Scheduler — click to open';
  statusBarItem.show();
  pushStateToWebview();
}

function formatMs(ms) {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h ? `${h}:` : '') + `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function pushStateToWebview() {
  providerRef?.postState({
    active: !!scheduled,
    remainingMs: scheduled ? Math.max(0, scheduled.fireAt - Date.now()) : 0
  });
}

// ---------------------------------------------------------------------------
// Delivery: apply options, inject prompt, trigger submission
// ---------------------------------------------------------------------------

function deliver(cfg) {
  try {
    if (cfg.target === 'existing') {
      deliverToExistingSession(cfg);
    } else {
      deliverToNewSession(cfg);
    }
  } catch (err) {
    vscode.window.showErrorMessage(`Claude Code Pilot failed: ${err.message}`);
  }
}

/** Launch a fresh `claude` CLI session with the selected flags + prompt. */
function deliverToNewSession(cfg) {
  const args = ['claude'];

  if (cfg.model && cfg.model !== 'default') args.push('--model', cfg.model);
  if (cfg.effort && cfg.effort !== 'default') args.push('--effort', cfg.effort);
  if (cfg.permissionMode && cfg.permissionMode !== 'default') {
    args.push('--permission-mode', cfg.permissionMode);
  }
  if (cfg.continueSession) args.push('-c');
  if (cfg.headless) args.push('-p');

  const command = args.join(' ') + ' ' + shellQuote(cfg.prompt);

  const cwd =
    vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length
      ? vscode.workspace.workspaceFolders[0].uri.fsPath
      : undefined;

  const term = vscode.window.createTerminal({ name: 'Claude (scheduled)', cwd });
  term.show(true);
  // sendText appends a newline → the command executes → Claude Code receives
  // the prompt as its initial input and starts working on it immediately.
  term.sendText(command, true);
  vscode.window.showInformationMessage('Claude Code Pilot: prompt submitted to a new Claude Code session.');
}

/** Reuse a running Claude Code terminal: switch model/effort via slash
 *  commands, then inject the prompt. Text and Enter are sent as separate
 *  writes so the terminal actually submits instead of just inserting text. */
function deliverToExistingSession(cfg) {
  const term =
    vscode.window.terminals.find((t) => /claude/i.test(t.name)) ||
    vscode.window.activeTerminal;

  if (!term) {
    // Nothing to reuse — fall back to launching a new session.
    deliverToNewSession(cfg);
    return;
  }

  term.show(true);

  const sends = [];
  if (cfg.model && cfg.model !== 'default') sends.push(`/model ${cfg.model}`);
  if (cfg.effort && cfg.effort !== 'default') sends.push(`/effort ${cfg.effort}`);
  sends.push(cfg.prompt.replace(/\r?\n/g, ' ')); // single line for reliable submit

  // Stagger sends slightly so the CLI processes each slash command
  // before the next line arrives. Each line's text and its Enter keystroke
  // are written separately (rather than text+"\r" in one sendText call) —
  // otherwise the CLI's paste-detection lumps them into one chunk and
  // treats the trailing "\r" as a literal newline instead of a submit.
  const STEP_MS = 800;
  const ENTER_DELAY_MS = 150;
  sends.forEach((line, i) => {
    const base = i * STEP_MS;
    setTimeout(() => term.sendText(line, false), base);
    setTimeout(() => term.sendText('', true), base + ENTER_DELAY_MS);
  });

  const note =
    cfg.permissionMode && cfg.permissionMode !== 'default'
      ? ' Note: permission mode cannot be changed in a running session — use Shift+Tab in the terminal, or target a new session.'
      : '';
  vscode.window.showInformationMessage('Claude Code Pilot: prompt submitted to existing session.' + note);
}

/** Quote a string for the user's default shell (PowerShell vs POSIX). */
function shellQuote(text) {
  const t = String(text ?? '');
  if (process.platform === 'win32') {
    // PowerShell single-quoted string: double any embedded single quotes.
    return `'${t.replace(/'/g, "''")}'`;
  }
  // POSIX: close quote, escaped quote, reopen quote.
  return `'${t.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Webview (the form UI)
// ---------------------------------------------------------------------------

class SchedulerViewProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getHtml(this.context.workspaceState.get(MEMENTO_KEY) || {});

    webviewView.webview.onDidReceiveMessage((msg) => {
      switch (msg.type) {
        case 'start':
          startTimer(msg.config, this.context);
          break;
        case 'runNow':
          this.context.workspaceState.update(MEMENTO_KEY, msg.config);
          deliver(msg.config);
          break;
        case 'cancel':
          cancelTimer(true);
          break;
      }
    });

    webviewView.onDidChangeVisibility(() => pushStateToWebview());
    pushStateToWebview();
  }

  postState(state) {
    this.view?.webview.postMessage({ type: 'state', ...state });
  }
}

function getHtml(saved) {
  const esc = (s) =>
    String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const sel = (field, value) => (saved[field] === value ? 'selected' : '');
  const chk = (field) => (saved[field] ? 'checked' : '');

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  :root { color-scheme: light dark; }
  body {
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    padding: 10px 12px 24px;
    font-size: 12px;
  }
  h3 {
    margin: 14px 0 6px;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--vscode-descriptionForeground);
    border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25));
    padding-bottom: 3px;
  }
  label { display: block; margin: 8px 0 3px; }
  textarea, select, input[type="number"], input[type="time"] {
    width: 100%;
    box-sizing: border-box;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 2px;
    padding: 4px 6px;
    font-family: inherit;
    font-size: 12px;
  }
  textarea { min-height: 90px; resize: vertical; font-family: var(--vscode-editor-font-family); }
  .row { display: flex; gap: 8px; }
  .row > div { flex: 1; }
  .check { display: flex; align-items: center; gap: 6px; margin: 6px 0; }
  .check input { margin: 0; }
  .hint { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 2px; }
  button {
    border: none; border-radius: 2px; padding: 6px 12px; cursor: pointer;
    font-size: 12px; margin-right: 6px; margin-top: 12px;
  }
  #start { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  #runNow, #cancel {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  #countdown {
    display: none;
    margin-top: 14px;
    padding: 10px;
    text-align: center;
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25));
    border-radius: 4px;
  }
  #countdown .time {
    font-family: var(--vscode-editor-font-family);
    font-size: 26px;
    letter-spacing: 0.06em;
  }
  #countdown .label { color: var(--vscode-descriptionForeground); font-size: 11px; }
</style>
</head>
<body>
  <h3>Prompt</h3>
  <textarea id="prompt" placeholder="What should Claude Code do when the timer expires?">${esc(saved.prompt)}</textarea>

  <h3>Claude Code model</h3>
  <label for="model">Model</label>
  <select id="model">
    <option value="default" ${sel('model', 'default')}>Session default</option>
    <option value="sonnet" ${sel('model', 'sonnet')}>Sonnet</option>
    <option value="opus" ${sel('model', 'opus')}>Opus</option>
    <option value="haiku" ${sel('model', 'haiku')}>Haiku</option>
    <option value="opusplan" ${sel('model', 'opusplan')}>Opus plan / Sonnet execute</option>
  </select>

  <label for="effort">Performance level (effort)</label>
  <select id="effort">
    <option value="default" ${sel('effort', 'default')}>Model default</option>
    <option value="low" ${sel('effort', 'low')}>Low</option>
    <option value="medium" ${sel('effort', 'medium')}>Medium</option>
    <option value="high" ${sel('effort', 'high')}>High</option>
    <option value="xhigh" ${sel('effort', 'xhigh')}>Extra high</option>
  </select>

  <h3>Actions</h3>
  <label for="permissionMode">Permission mode</label>
  <select id="permissionMode">
    <option value="default" ${sel('permissionMode', 'default')}>Manual (ask before actions)</option>
    <option value="acceptEdits" ${sel('permissionMode', 'acceptEdits')}>Accept edits (ask for shell)</option>
    <option value="plan" ${sel('permissionMode', 'plan')}>Plan (read-only planning)</option>
    <option value="dontAsk" ${sel('permissionMode', 'dontAsk')}>Don't ask (deny anything unlisted)</option>
  </select>
  <div class="hint">Unattended runs work best with "Accept edits" or "Plan". Modes that skip prompts entirely act without you present — configure those deliberately in Claude Code itself.</div>

  <div class="check"><input type="checkbox" id="continueSession" ${chk('continueSession')}><label for="continueSession" style="margin:0">Continue most recent conversation (-c)</label></div>
  <div class="check"><input type="checkbox" id="headless" ${chk('headless')}><label for="headless" style="margin:0">Headless print mode (-p): run, print result, exit</label></div>

  <label for="target">Deliver to</label>
  <select id="target">
    <option value="new" ${sel('target', 'new')}>New Claude Code terminal</option>
    <option value="existing" ${sel('target', 'existing')}>Existing Claude Code terminal</option>
  </select>
  <div class="hint">Existing session: model/effort switch via /model and /effort; permission mode keeps its current value.</div>

  <h3>Timer</h3>
  <label for="timerMode">Fire</label>
  <select id="timerMode">
    <option value="in" ${sel('timerMode', 'in')}>After a delay</option>
    <option value="at" ${sel('timerMode', 'at')}>At a specific time</option>
  </select>

  <div id="delayFields" class="row">
    <div><label for="minutes">Minutes</label><input type="number" id="minutes" min="0" value="${esc(saved.minutes ?? 10)}"></div>
    <div><label for="seconds">Seconds</label><input type="number" id="seconds" min="0" max="59" value="${esc(saved.seconds ?? 0)}"></div>
  </div>
  <div id="atFields" style="display:none">
    <label for="atTime">Time (today, or tomorrow if already past)</label>
    <input type="time" id="atTime" value="${esc(saved.atTime ?? '')}">
  </div>

  <button id="start">Start timer</button>
  <button id="runNow">Run now</button>
  <button id="cancel">Cancel timer</button>

  <div id="countdown">
    <div class="time" id="countTime">00:00</div>
    <div class="label">until the prompt is submitted</div>
  </div>

<script>
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  function readConfig() {
    return {
      prompt: $('prompt').value.trim(),
      model: $('model').value,
      effort: $('effort').value,
      permissionMode: $('permissionMode').value,
      continueSession: $('continueSession').checked,
      headless: $('headless').checked,
      target: $('target').value,
      timerMode: $('timerMode').value,
      minutes: $('minutes').value,
      seconds: $('seconds').value,
      atTime: $('atTime').value
    };
  }

  function requirePrompt(cfg) {
    if (!cfg.prompt) { $('prompt').focus(); return false; }
    return true;
  }

  $('timerMode').addEventListener('change', () => {
    const at = $('timerMode').value === 'at';
    $('delayFields').style.display = at ? 'none' : 'flex';
    $('atFields').style.display = at ? 'block' : 'none';
  });
  $('timerMode').dispatchEvent(new Event('change'));

  $('start').addEventListener('click', () => {
    const cfg = readConfig();
    if (requirePrompt(cfg)) vscode.postMessage({ type: 'start', config: cfg });
  });
  $('runNow').addEventListener('click', () => {
    const cfg = readConfig();
    if (requirePrompt(cfg)) vscode.postMessage({ type: 'runNow', config: cfg });
  });
  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type !== 'state') return;
    $('countdown').style.display = msg.active ? 'block' : 'none';
    if (msg.active) {
      const total = Math.round(msg.remainingMs / 1000);
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      $('countTime').textContent =
        (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    }
  });
</script>
</body>
</html>`;
}

module.exports = { activate, deactivate };
