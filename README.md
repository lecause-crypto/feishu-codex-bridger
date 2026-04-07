# feishu-codex-bridger

A Feishu bot that lets you remotely control Codex CLI (AI coding, automation, and workflows) from chat.

通过飞书长连接，实现远程控制codex CLI，从而继续您的工作推进。

## What it does

- Receives Feishu message events via long connection (`@larksuiteoapi/node-sdk`).
- Handles slash commands and plain-text Codex prompts.
- Runs Codex through a per-project warm app-server session.
- Keeps project/workdir state in memory.

## Requirements

- Node.js 18+
- PowerShell on Windows, or a compatible shell on macOS
- Feishu app credentials
- Local Codex CLI installed (`@openai/codex`)

需要安装Node.js 18+以上，安装codex CLI，自建一个飞书机器人（https://open.feishu.cn/app）。

## Setup

1. Install dependencies:

```powershell
npm install
```

2. Configure `.env`:

```env
FEISHU_APP_ID=your_app_id
FEISHU_APP_SECRET=your_app_secret
```

3. Copy the sample project config:

```powershell
Copy-Item .\projects.yaml.example .\projects.yaml
```

4. Update local paths in `projects.yaml`.

`projects.yaml.example` includes both Windows and macOS workdir examples. Replace the sample paths with real local paths on your machine.

Example:

```yaml
defaultProject: work
defaultModelProfile: fast
defaultExecutionMode: unsafe
defaultThreadStartMode: resume-last
typingEmojiType: Typing
waitingEmojiType: Pin

projects:
  work:
    # Windows:
    # workdir: C:/Users/yourname/Documents/work/project-a
    # macOS:
    workdir: /Users/yourname/Documents/work/project-a
    description: main workspace

modelProfiles:
  fast:
    model: gpt-5.4-mini
    reasoningEffort: low
    description: gpt-5.4-mini + low

  deep:
    model: gpt-5.4
    reasoningEffort: high
    description: gpt-5.4 + high

  coding:
    model: gpt-5.3-codex
    reasoningEffort: medium
    description: gpt-5.3-codex + medium
```

5. Start the bot:

```powershell
npm start
```

## Commands

- `/ping`
  - Check whether the bot is online.
- `/help`
  - Show command help.
- `/status`
  - Show current project, workdir, model profile, exec mode, current thread, and thread status.
- `/health`
  - Show runtime/process/socket/readyz health for the current Codex app-server runtime.
- `/use <name>`
  - Switch current project from `projects.yaml`.
- `/model <name>`
  - Switch current model profile from `projects.yaml`.
- `/execmode <safe|unsafe>`
  - Switch execution approval/sandbox level.
- `/mode <safe|unsafe>`
  - Backward-compatible alias for `/execmode`.
- `/ls`
  - List the first 20 files or directories in the current workdir.
- `/tree`
  - Show a top-level directory summary.
- `/read <path>`
  - Read a file inside the current project. Path escape is blocked.
- `/threads`
  - List historical Codex threads for the current `workdir`, sorted by `updated_at`.
  - Includes `vscode`, `appServer`, and `exec` thread sources.
- `/threads loaded`
  - List thread IDs currently loaded in app-server memory. If available, thread names are also shown.
- `/thread <index>`
  - Resume one thread from the latest `/threads` result.
- `/thread 0`
  - Start a new thread explicitly.
- `/thread new`
  - Same as `/thread 0`.
- `/name <title>`
  - Set or update the current thread name.
- `/codex <prompt>`
  - Run one explicit Codex turn in the current project.
- Plain text message
  - Any non-slash message is treated as a Codex prompt automatically.
- `/cancel`
  - Interrupt the current in-flight Codex turn.
- `/reset`
  - Restart the entire bridge process in-place from the bot window supervisor.

## Session lifecycle

- Same `project + workdir + model profile + exec mode`: reuse warm session.
- Project switch (`/use`): reset previous project session.
- Model switch (`/model`): reset current project session; next call cold starts with the new profile.
- Exec mode switch (`/execmode`): reset current project session; next call cold starts with the new execution level.
- Explicit thread switch (`/thread 0`, `/thread new`, `/thread <index>`): switch the current thread binding.
- Default thread choice after cold start comes from `defaultThreadStartMode` in `projects.yaml`:
  - `new`
  - `resume-last`
- app-server crash/unhealthy: auto restart and cold start.
- `/reset`: restart the whole bridge process; not a session-only reset anymore.

## Status Output

`/status` currently returns:

```text
Project       : work
Workdir       : /Users/yourname/Documents/work/project-a
Model         : fast (gpt-5.4-mini, low)
ExecMode      : unsafe
Thread        : 019d...
Thread Status : idle
```

`Thread Status` meanings:
- `notLoaded`
  - No thread is currently bound in the current runtime.
- `idle`
  - A thread is bound, but no turn is running.
- `active`
  - A thread is bound, and an active turn is currently running.
- `systemError`
  - The runtime hit an internal transport/process error and needs recovery.

When `Thread Status : notLoaded`, `/status` also shows `Thread Next`:
- `start a new thread`
- or `resume <threadId>`
- or `start a new thread (no historical thread found)`

## Health Output

`/health` currently returns:

```text
Runtime  : running
Process  : alive
Socket   : open
Readyz   : ok
Reason   : ok
```

## Execution Modes

- `safe`
  - Uses `workspace-write`
  - Denies Codex approval requests
- `unsafe`
  - Uses `danger-full-access`
  - Auto-approves Codex requests for the current warm session
  - Intended only for trusted local use

The startup default comes from `defaultExecutionMode` in `projects.yaml`.

## Thread Naming

- Use `/name <title>` to set or update the current thread name.
- Named threads will show their title in `/threads`.
- If the thread is still loaded in memory, `/threads loaded` also tries to show the same name.

## Scripts

- `npm start` -> run bot
- `npm run dev` -> watch mode
- `npm run typecheck` -> TypeScript type check

## Windows Startup Task

- `start-feishu-bot.ps1` -> checks `.runtime/bot.pid`; if the bot is not running, opens one visible PowerShell window for the bot, keeps the live output in that window, and writes watchdog events to `.runtime/watchdog.log`
- `register-feishu-bot-task.ps1` -> registers a Windows Scheduled Task named `FeishuCodexBridger` to start the bot at logon and check every 10 minutes
- `unregister-feishu-bot-task.ps1` -> removes that scheduled task

Example:

```powershell
powershell -ExecutionPolicy Bypass -File .\register-feishu-bot-task.ps1
```
