import { spawn, type ChildProcessByStdio } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import type { Readable } from 'node:stream';
import { createServer } from 'node:net';
import { delimiter, join, resolve } from 'node:path';

export type CodexSessionMode = 'cold_start' | 'warm_process';
export type CodexProgressSource = 'reasoning_summary' | 'agent_message' | 'status';

export interface CodexProgressUpdate {
  source: CodexProgressSource;
  text: string;
}

interface PersistedSessionState {
  projectName: string;
  workdir: string;
  updatedAt: string | null;
}

interface JsonRpcRequestMessage {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponseMessage {
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface JsonRpcNotificationMessage {
  method: string;
  params?: unknown;
}

interface JsonRpcNotificationOnlyMessage {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

function isJsonRpcResponseMessage(message: unknown): message is JsonRpcResponseMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'id' in message &&
    (Object.prototype.hasOwnProperty.call(message, 'result') ||
      Object.prototype.hasOwnProperty.call(message, 'error'))
  );
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface ActiveTurnTracker {
  turnId: string;
  output: string;
  agentMessageItemId: string | null;
  reasoningItemId: string | null;
  reasoningSummaryText: string;
  agentMessageText: string;
  lastProgressText: string;
  upstreamRetryCount: number;
  upstreamRetryReasons: string[];
  onProgress?: (update: CodexProgressUpdate) => void;
  resolve: (value: TurnCompletion) => void;
  reject: (error: Error) => void;
}

interface RuntimeSession {
  projectName: string;
  workdir: string;
  env: NodeJS.ProcessEnv;
  model: string;
  effort: string;
  executionMode: 'safe' | 'unsafe';
  threadId: string;
  threadStatus: 'notLoaded' | 'idle' | 'systemError' | 'active';
  readyzUrl: string;
  process: ChildProcessByStdio<null, Readable, Readable>;
  socket: WebSocket;
  pendingRequests: Map<number, PendingRequest>;
  nextRequestId: number;
  requestChain: Promise<void>;
  activeTurn: ActiveTurnTracker | null;
}

interface TurnCompletion {
  status: string;
  errorMessage?: string;
}

interface PreparedSessionFiles {
  projectName: string;
  workdir: string;
  env: NodeJS.ProcessEnv;
  model: string;
  effort: string;
  executionMode: 'safe' | 'unsafe';
  threadStartMode: 'new' | 'resume-last';
}

export interface CodexSessionStatus {
  projectName: string;
  hasSession: boolean;
  nextMode: CodexSessionMode;
  updatedAt: string | null;
  runtimeState: 'warm' | 'stopped';
  threadId: string | null;
  threadStatus: 'notLoaded' | 'idle' | 'systemError' | 'active';
}

export interface CodexRuntimeHealth {
  projectName: string;
  workdir: string;
  hasRuntime: boolean;
  processAlive: boolean;
  socketOpen: boolean;
  readyzOk: boolean;
  reason: string;
  threadId: string | null;
}

export interface CodexInterruptResult {
  interrupted: boolean;
  message: string;
}

export interface CodexThreadListItem {
  id: string;
  title: string;
  preview: string;
  createdAt: string | null;
  updatedAt: string | null;
  status: string | null;
}

export interface CodexLoadedThreadItem {
  id: string;
  title: string | null;
}

export interface CodexResumeResult {
  threadId: string;
  title: string | null;
}

export interface CodexStartThreadResult {
  threadId: string;
}

export interface CodexSetThreadNameResult {
  threadId: string;
  name: string;
}

export interface RunCodexSessionParams {
  projectName: string;
  workdir: string;
  prompt: string;
  timeoutMs: number;
  model: string;
  effort: string;
  executionMode: 'safe' | 'unsafe';
  threadStartMode: 'new' | 'resume-last';
  onProgress?: (update: CodexProgressUpdate) => void;
}

export interface RunCodexSessionResult {
  sessionMode: CodexSessionMode;
  output: string;
}

const SESSION_ROOT = resolve(process.cwd(), '.codex-sessions');
const APP_SERVER_START_TIMEOUT_MS = 15_000;
const SOCKET_CONNECT_TIMEOUT_MS = 15_000;
const WebSocketCtor = globalThis.WebSocket as typeof WebSocket | undefined;
const THREAD_SOURCE_KINDS = ['vscode', 'appServer', 'exec'] as const;

function getGlobalCodexHome(): string | undefined {
  const homeBase =
    process.env.CODEX_HOME ??
    process.env.HOME ??
    process.env.USERPROFILE ??
    homedir();

  if (!homeBase) {
    return undefined;
  }

  if (process.env.CODEX_HOME) {
    return resolve(process.env.CODEX_HOME);
  }

  return resolve(homeBase, '.codex');
}

function sanitizeProjectName(projectName: string): string {
  return projectName.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getProjectSessionRoot(projectName: string): string {
  return join(SESSION_ROOT, sanitizeProjectName(projectName));
}

function getProjectStateFile(projectName: string): string {
  return join(getProjectSessionRoot(projectName), 'state.json');
}

function ensureProjectDirectories(projectName: string): void {
  mkdirSync(getProjectSessionRoot(projectName), { recursive: true });
}

function buildSessionEnv(): NodeJS.ProcessEnv {
  const codexHome = getGlobalCodexHome();

  if (!codexHome) {
    throw new Error(`global CODEX_HOME is unavailable for platform ${process.platform}`);
  }

  mkdirSync(codexHome, { recursive: true });

  return {
    ...process.env,
    CODEX_HOME: codexHome,
  };
}

function loadPersistedState(projectName: string): PersistedSessionState | null {
  const stateFile = getProjectStateFile(projectName);

  if (!existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')) as PersistedSessionState;
  } catch {
    return null;
  }
}

function writePersistedState(state: PersistedSessionState): void {
  ensureProjectDirectories(state.projectName);
  writeFileSync(getProjectStateFile(state.projectName), JSON.stringify(state, null, 2), 'utf8');
}

function prepareSessionFiles(projectName: string, workdir: string): PreparedSessionFiles {
  ensureProjectDirectories(projectName);

  return {
    projectName,
    workdir,
    env: buildSessionEnv(),
    model: '',
    effort: '',
    executionMode: 'safe',
    threadStartMode: 'new',
  };
}

function resolveCodexExecutable(): string {
  const commandName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const pathEntries = (process.env.PATH ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const entry of pathEntries) {
    const candidate = join(entry, commandName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  const candidates: string[] = [];

  if (process.platform === 'win32') {
    const base = process.env.APPDATA ?? '';
    candidates.push(
      join(
        base,
        'npm',
        'node_modules',
        '@openai',
        'codex',
        'node_modules',
        '@openai',
        'codex-win32-x64',
        'vendor',
        'x86_64-pc-windows-msvc',
        'codex',
        'codex.exe',
      ),
      join(
        base,
        'npm',
        'node_modules',
        '@openai',
        'codex',
        'node_modules',
        '@openai',
        'codex-win32-arm64',
        'vendor',
        'aarch64-pc-windows-msvc',
        'codex',
        'codex.exe',
      ),
    );
  } else {
    const home = homedir();
    candidates.push(
      join(home, '.local', 'nodejs', 'bin', 'codex'),
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(`codex executable not found for platform ${process.platform}`);
}

function buildAppServerArgs(url: string): string[] {
  return ['app-server', '--listen', url];
}

function allocatePort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();

    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        rejectPromise(new Error('failed to allocate local port'));
        return;
      }

      const { port } = address;
      server.close((error) => {
        if (error) {
          rejectPromise(error);
          return;
        }

        resolvePromise(port);
      });
    });
  });
}

function waitForProcessSpawn(process: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timeoutHandle = setTimeout(() => {
      cleanup();
      rejectPromise(new Error('Codex app-server start timed out'));
    }, APP_SERVER_START_TIMEOUT_MS);

    const onExit = (code: number | null) => {
      cleanup();
      rejectPromise(new Error(`Codex app-server exited before ready (code=${code ?? 'null'})`));
    };

    const onError = (error: Error) => {
      cleanup();
      rejectPromise(error);
    };

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      process.off('spawn', onSpawn);
      process.off('exit', onExit);
      process.off('error', onError);
    };

    const onSpawn = () => {
      cleanup();
      resolvePromise();
    };

    process.once('spawn', onSpawn);
    process.once('exit', onExit);
    process.once('error', onError);
  });
}

function checkReadyz(readyzUrl: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const request = httpRequest(readyzUrl, { method: 'GET' }, (response) => {
      response.resume();
      resolvePromise((response.statusCode ?? 500) >= 200 && (response.statusCode ?? 500) < 300);
    });

    request.on('error', () => {
      resolvePromise(false);
    });

    request.setTimeout(1_000, () => {
      request.destroy();
      resolvePromise(false);
    });

    request.end();
  });
}

async function waitForReadyz(
  readyzUrl: string,
  process: ChildProcessByStdio<null, Readable, Readable>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (process.exitCode !== null) {
      throw new Error(`Codex app-server exited before ready (code=${process.exitCode})`);
    }

    if (await checkReadyz(readyzUrl)) {
      return;
    }

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }

  throw new Error('Codex app-server start timed out');
}

function connectWebSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  if (!WebSocketCtor) {
    return Promise.reject(new Error('WebSocket is not available in this Node.js runtime'));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocketCtor(url);
    const timeoutHandle = setTimeout(() => {
      cleanup();
      try {
        socket.close();
      } catch {
        // ignore close errors while timing out
      }
      rejectPromise(new Error('connecting to Codex app-server timed out'));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
    };

    const onOpen = () => {
      cleanup();
      resolvePromise(socket);
    };

    const onError = () => {
      cleanup();
      rejectPromise(new Error(`failed to connect to Codex app-server at ${url}`));
    };

    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
  });
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return typeof error === 'string' ? error : 'unknown error';
}

function formatCodexErrorInfo(errorInfo: unknown): string {
  if (!errorInfo) {
    return 'unknown';
  }

  if (typeof errorInfo === 'string') {
    return errorInfo;
  }

  if (typeof errorInfo === 'object') {
    const entries = Object.entries(errorInfo as Record<string, unknown>);
    if (entries.length === 1) {
      const [kind, value] = entries[0];
      if (value && typeof value === 'object' && 'httpStatusCode' in (value as Record<string, unknown>)) {
        const status = (value as { httpStatusCode?: number | null }).httpStatusCode;
        return `${kind}${status ? `(http=${status})` : ''}`;
      }

      return kind;
    }
  }

  return 'unknown';
}

function summarizeRetryMessage(message: string): string {
  const compact = message.replace(/\s+/g, ' ').trim();
  const reconnectMatch = compact.match(/reconnecting\.\.\.\s*(\d+)\/(\d+)/i);

  if (reconnectMatch) {
    return `reconnecting ${reconnectMatch[1]}/${reconnectMatch[2]}`;
  }

  return compact || 'retrying';
}

function shouldAttemptAutoRecovery(message: string): boolean {
  const normalized = message.toLowerCase();

  return (
    normalized.includes('codex session closed') ||
    normalized.includes('codex app-server exited') ||
    normalized.includes('failed to connect to codex app-server') ||
    normalized.includes('connecting to codex app-server timed out') ||
    normalized.includes('failed to send json-rpc request') ||
    normalized.includes('socket') ||
    normalized.includes('transport')
  );
}

function getApprovalPolicy(mode: 'safe' | 'unsafe'): 'never' | 'on-request' {
  return mode === 'unsafe' ? 'on-request' : 'never';
}

function formatStartedStatus(itemType: string): string | null {
  switch (itemType) {
    case 'reasoning':
      return 'Thinking through the task...';
    case 'agentMessage':
      return 'Drafting the reply...';
    case 'commandExecution':
      return 'Running a command...';
    case 'fileChange':
      return 'Applying file changes...';
    case 'mcpToolCall':
      return 'Calling a tool...';
    case 'plan':
      return 'Planning next steps...';
    default:
      return null;
  }
}

function previewProgressText(text: string, maxChars = 120): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, maxChars)}...`;
}

class CodexSessionManager {
  private readonly codexCmd = resolveCodexExecutable();
  private readonly runtimes = new Map<string, RuntimeSession>();
  private exitHooksRegistered = false;

  constructor() {
    this.registerExitHooks();
  }

  getStatus(projectName: string, workdir: string): CodexSessionStatus {
    const persistedState = loadPersistedState(projectName);
    const runtime = this.runtimes.get(projectName);
    const runtimeMatches = Boolean(runtime && runtime.workdir === workdir);
    const hasSession = Boolean(runtimeMatches && runtime?.threadId);

    let nextMode: CodexSessionMode = 'cold_start';
    if (runtimeMatches && runtime?.threadId) {
      nextMode = 'warm_process';
    }

    return {
      projectName,
      hasSession,
      nextMode,
      updatedAt: persistedState?.updatedAt ?? null,
      runtimeState: runtimeMatches ? 'warm' : 'stopped',
      threadId: runtimeMatches && runtime?.threadId ? runtime.threadId : null,
      threadStatus:
        runtimeMatches && runtime?.threadId
          ? runtime.threadStatus
          : 'notLoaded',
    };
  }

  async getRuntimeHealth(projectName: string, workdir: string): Promise<CodexRuntimeHealth> {
    const runtime = this.runtimes.get(projectName);

    if (!runtime || runtime.workdir !== workdir) {
      return {
        projectName,
        workdir,
        hasRuntime: false,
        processAlive: false,
        socketOpen: false,
        readyzOk: false,
        reason: 'no warm runtime',
        threadId: null,
      };
    }

    const health = await this.checkRuntimeHealth(runtime);
    return {
      projectName,
      workdir,
      hasRuntime: true,
      processAlive: health.processAlive,
      socketOpen: health.socketOpen,
      readyzOk: health.readyzOk,
      reason: health.reason,
      threadId: runtime.threadId || null,
    };
  }

  async runPrompt(params: RunCodexSessionParams): Promise<RunCodexSessionResult> {
    const prepared = prepareSessionFiles(params.projectName, params.workdir);
    prepared.model = params.model;
    prepared.effort = params.effort;
    prepared.executionMode = params.executionMode;
    prepared.threadStartMode = params.threadStartMode;
    let runtimeInfo = await this.ensureRuntime(prepared);
    let output: string;

    try {
      output = await this.enqueueTurn(
        runtimeInfo.runtime,
        params.prompt,
        params.timeoutMs,
        params.onProgress,
      );
    } catch (error) {
      const message = extractErrorMessage(error);
      const recovered = await this.tryAutoRecover(prepared, runtimeInfo.runtime, message);

      if (!recovered) {
        throw error;
      }

      runtimeInfo = recovered;
      output = await this.enqueueTurn(
        runtimeInfo.runtime,
        params.prompt,
        params.timeoutMs,
        params.onProgress,
      );
    }

    writePersistedState({
      projectName: params.projectName,
      workdir: params.workdir,
      updatedAt: new Date().toISOString(),
    });

    return {
      sessionMode: runtimeInfo.mode,
      output,
    };
  }

  resetProject(projectName: string, reason: string): void {
    const runtime = this.runtimes.get(projectName);
    if (runtime) {
      this.closeRuntime(runtime, reason);
    }

    rmSync(getProjectSessionRoot(projectName), { recursive: true, force: true });
    this.logInfo(`[codex-session] session reset project=${projectName} reason=${reason}`);
  }

  async interruptProject(projectName: string, workdir: string): Promise<CodexInterruptResult> {
    const runtime = this.runtimes.get(projectName);

    if (!runtime || runtime.workdir !== workdir) {
      return {
        interrupted: false,
        message: 'No active Codex runtime for the current project.',
      };
    }

    if (!runtime.activeTurn) {
      return {
        interrupted: false,
        message: 'No active Codex task is currently running.',
      };
    }

    try {
      await this.sendRequest(runtime, 'turn/interrupt', {
        threadId: runtime.threadId,
        turnId: runtime.activeTurn.turnId,
      });

      return {
        interrupted: true,
        message: 'Interrupt signal sent to the current Codex task.',
      };
    } catch (error) {
      return {
        interrupted: false,
        message: `Failed to interrupt the current Codex task: ${extractErrorMessage(error)}`,
      };
    }
  }

  async listThreads(
    projectName: string,
    workdir: string,
    model: string,
    effort: string,
    executionMode: 'safe' | 'unsafe',
    limit = 10,
  ): Promise<CodexThreadListItem[]> {
    const prepared = prepareSessionFiles(projectName, workdir);
    prepared.model = model;
    prepared.effort = effort;
    prepared.executionMode = executionMode;

    const runtime = await this.ensureTransport(prepared);
    const response = (await this.sendRequest(runtime, 'thread/list', {
      cwd: workdir,
      sourceKinds: [...THREAD_SOURCE_KINDS],
      sortKey: 'updated_at',
      limit,
    })) as {
      data?: Array<Record<string, unknown>>;
    };

    return (response.data ?? [])
      .map((thread) => this.normalizeThreadListItem(thread))
      .filter((item): item is CodexThreadListItem => item !== null);
  }

  async resumeThread(
    projectName: string,
    workdir: string,
    model: string,
    effort: string,
    executionMode: 'safe' | 'unsafe',
    threadId: string,
  ): Promise<CodexResumeResult> {
    const prepared = prepareSessionFiles(projectName, workdir);
    prepared.model = model;
    prepared.effort = effort;
    prepared.executionMode = executionMode;

    const runtime = await this.ensureTransport(prepared);
    if (runtime.activeTurn) {
      throw new Error('Cannot resume another thread while a Codex task is running.');
    }

    const resumedThreadId = await this.resumeThreadById(runtime, threadId, workdir, model);

    runtime.model = model;
    runtime.effort = effort;
    runtime.executionMode = executionMode;
    runtime.threadId = resumedThreadId;
    runtime.threadStatus = 'idle';

    writePersistedState({
      projectName,
      workdir,
      updatedAt: new Date().toISOString(),
    });

    return {
      threadId: resumedThreadId,
      title: null,
    };
  }

  async startNewThread(
    projectName: string,
    workdir: string,
    model: string,
    effort: string,
    executionMode: 'safe' | 'unsafe',
  ): Promise<CodexStartThreadResult> {
    const prepared = prepareSessionFiles(projectName, workdir);
    prepared.model = model;
    prepared.effort = effort;
    prepared.executionMode = executionMode;

    const runtime = await this.ensureTransport(prepared);
    if (runtime.activeTurn) {
      throw new Error('Cannot start a new thread while a Codex task is running.');
    }

    runtime.model = model;
    runtime.effort = effort;
    runtime.executionMode = executionMode;
    runtime.threadId = await this.startThread(runtime, workdir, model);
    runtime.threadStatus = 'idle';

    writePersistedState({
      projectName,
      workdir,
      updatedAt: new Date().toISOString(),
    });

    return {
      threadId: runtime.threadId,
    };
  }

  async setThreadName(
    projectName: string,
    workdir: string,
    name: string,
  ): Promise<CodexSetThreadNameResult> {
    const runtime = this.runtimes.get(projectName);

    if (!runtime || runtime.workdir !== workdir) {
      throw new Error('No active Codex runtime for the current project.');
    }

    if (!runtime.threadId) {
      throw new Error('No active Codex thread is currently bound.');
    }

    await this.sendRequest(runtime, 'thread/name/set', {
      threadId: runtime.threadId,
      name,
    });

    return {
      threadId: runtime.threadId,
      name,
    };
  }

  async listLoadedThreads(
    projectName: string,
    workdir: string,
    model: string,
    effort: string,
    executionMode: 'safe' | 'unsafe',
  ): Promise<CodexLoadedThreadItem[]> {
    const prepared = prepareSessionFiles(projectName, workdir);
    prepared.model = model;
    prepared.effort = effort;
    prepared.executionMode = executionMode;

    const runtime = await this.ensureTransport(prepared);
    const response = (await this.sendRequest(runtime, 'thread/loaded/list', {})) as {
      data?: unknown[];
    };

    const threadIds = (response.data ?? []).filter((item): item is string => typeof item === 'string');

    return Promise.all(
      threadIds.map(async (threadId) => ({
        id: threadId,
        title: await this.readThreadName(runtime, threadId),
      })),
    );
  }

  shutdownAll(): void {
    for (const runtime of this.runtimes.values()) {
      this.closeRuntime(runtime, 'process_exit');
    }
  }

  private logInfo(_message: string): void {}

  private logWarn(_message: string): void {}

  private registerExitHooks(): void {
    if (this.exitHooksRegistered) {
      return;
    }

    this.exitHooksRegistered = true;

    process.once('exit', () => {
      this.shutdownAll();
    });
    process.once('SIGINT', () => {
      this.shutdownAll();
      process.exit(130);
    });
    process.once('SIGTERM', () => {
      this.shutdownAll();
      process.exit(143);
    });
  }

  private async ensureRuntime(
    prepared: PreparedSessionFiles,
  ): Promise<{ runtime: RuntimeSession; mode: CodexSessionMode }> {
    const existing = this.runtimes.get(prepared.projectName);

    if (
      existing &&
      existing.workdir === prepared.workdir &&
      existing.executionMode === prepared.executionMode &&
      existing.socket.readyState === WebSocket.OPEN &&
      existing.threadId
    ) {
      const health = await this.checkRuntimeHealth(existing);
      if (!health.healthy) {
        this.logWarn(
          `[codex-session] warm process unhealthy project=${prepared.projectName} thread=${existing.threadId || '(uninitialized)'} reason=${health.reason} readyz=${health.readyzOk ? 'ok' : 'fail'} socket=${health.socketOpen ? 'open' : 'closed'} process=${health.processAlive ? 'alive' : 'dead'}; restarting`,
        );
        this.closeRuntime(existing, 'unhealthy_runtime');
      } else {
      this.logInfo(
        `[codex-session] warm process project=${prepared.projectName} workdir=${prepared.workdir}`,
      );
      return {
        runtime: existing,
        mode: 'warm_process',
      };
      }
    }

    const runtime = await this.ensureTransport(prepared);
    if (runtime.threadId) {
      return {
        runtime,
        mode: 'warm_process',
      };
    }

    if (prepared.threadStartMode === 'resume-last') {
      const latestThread = await this.findLatestThread(runtime, prepared.workdir);
      if (latestThread) {
        runtime.threadId = await this.resumeThreadById(
          runtime,
          latestThread.id,
          prepared.workdir,
          prepared.model,
        );
        runtime.threadStatus = 'idle';
        this.logInfo(
          `[codex-session] resumed last thread project=${prepared.projectName} thread=${runtime.threadId}`,
        );

        return {
          runtime,
          mode: 'cold_start',
        };
      }
    }

    try {
      runtime.threadId = await this.startThread(
        runtime,
        prepared.workdir,
        prepared.model,
      );
      runtime.threadStatus = 'idle';
      this.logInfo(
        `[codex-session] cold start project=${prepared.projectName} thread=${runtime.threadId}`,
      );

      return {
        runtime,
        mode: 'cold_start',
      };
    } catch (error) {
      this.closeRuntime(runtime, 'startup_failed');
      throw error;
    }
  }

  private async ensureTransport(prepared: PreparedSessionFiles): Promise<RuntimeSession> {
    const existing = this.runtimes.get(prepared.projectName);

    if (
      existing &&
      existing.workdir === prepared.workdir &&
      existing.executionMode === prepared.executionMode &&
      existing.socket.readyState === WebSocket.OPEN
    ) {
      const health = await this.checkRuntimeHealth(existing);
      if (!health.healthy) {
        this.logWarn(
          `[codex-session] warm process unhealthy project=${prepared.projectName} thread=${existing.threadId || '(uninitialized)'} reason=${health.reason} readyz=${health.readyzOk ? 'ok' : 'fail'} socket=${health.socketOpen ? 'open' : 'closed'} process=${health.processAlive ? 'alive' : 'dead'}; restarting`,
        );
        this.closeRuntime(existing, 'unhealthy_runtime');
      } else {
        return existing;
      }
    }

    if (existing && this.runtimes.get(prepared.projectName) === existing) {
      this.closeRuntime(existing, 'stale_runtime');
    }

    const port = await allocatePort();
    const url = `ws://127.0.0.1:${port}`;
    const readyzUrl = `http://127.0.0.1:${port}/readyz`;
    const codexHome = prepared.env.CODEX_HOME ?? '(unset)';

    this.logInfo(
      `[codex-session] starting app-server project=${prepared.projectName} workdir=${prepared.workdir} codexHome=${codexHome}`,
    );
    const child = spawn(
      this.codexCmd,
      buildAppServerArgs(url),
      {
        cwd: prepared.workdir,
        env: prepared.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      const line = chunk.trim();
      if (line) {
        this.logInfo(`[codex-app] ${line}`);
      }
    });
    child.stderr.on('data', (chunk: string) => {
      const line = chunk.trim();
      if (line) {
        this.logWarn(`[codex-app] ${line}`);
      }
    });

    await waitForProcessSpawn(child);
    await waitForReadyz(readyzUrl, child, APP_SERVER_START_TIMEOUT_MS);
    this.logInfo(`[codex-session] app-server ready project=${prepared.projectName} readyz=${readyzUrl}`);
    const socket = await connectWebSocket(url, SOCKET_CONNECT_TIMEOUT_MS);
    this.logInfo(`[codex-session] local transport connected project=${prepared.projectName} url=${url}`);

    const runtime = this.createRuntime(prepared, child, socket, readyzUrl);
    this.runtimes.set(prepared.projectName, runtime);

    try {
      await this.initialize(runtime);
      return runtime;
    } catch (error) {
      this.closeRuntime(runtime, 'startup_failed');
      throw error;
    }
  }

  private normalizeThreadListItem(thread: Record<string, unknown>): CodexThreadListItem | null {
    const id = typeof thread.id === 'string' ? thread.id : null;
    if (!id) {
      return null;
    }

    const title =
      this.firstString(thread.name, thread.title, thread.preview, thread.id) ?? id;
    const preview = this.firstString(thread.preview, thread.summary, thread.name) ?? '(no preview)';
    const createdAt = this.normalizeTimestamp(thread.createdAt ?? thread.created_at);
    const updatedAt = this.normalizeTimestamp(thread.updatedAt ?? thread.updated_at);
    const status = this.normalizeStatus(thread.status);

    return {
      id,
      title,
      preview,
      createdAt,
      updatedAt,
      status,
    };
  }

  private firstString(...values: unknown[]): string | null {
    for (const value of values) {
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
    }

    return null;
  }

  private normalizeTimestamp(value: unknown): string | null {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
      const milliseconds = value > 10_000_000_000 ? value : value * 1000;
      return new Date(milliseconds).toISOString();
    }

    return null;
  }

  private normalizeStatus(value: unknown): string | null {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }

    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record.type === 'string' && record.type.trim().length > 0) {
        return record.type.trim();
      }
    }

    return null;
  }

  private async findLatestThread(
    runtime: RuntimeSession,
    workdir: string,
  ): Promise<CodexThreadListItem | null> {
    const response = (await this.sendRequest(runtime, 'thread/list', {
      cwd: workdir,
      sourceKinds: [...THREAD_SOURCE_KINDS],
      sortKey: 'updated_at',
      limit: 1,
    })) as {
      data?: Array<Record<string, unknown>>;
    };

    const items = (response.data ?? [])
      .map((thread) => this.normalizeThreadListItem(thread))
      .filter((item): item is CodexThreadListItem => item !== null);

    return items[0] ?? null;
  }

  private async readThreadName(
    runtime: RuntimeSession,
    threadId: string,
  ): Promise<string | null> {
    try {
      const response = (await this.sendRequest(runtime, 'thread/read', {
        threadId,
        includeTurns: false,
      })) as {
        thread?: {
          name?: string | null;
        };
      };

      const name = response.thread?.name;
      return typeof name === 'string' && name.trim().length > 0 ? name.trim() : null;
    } catch {
      return null;
    }
  }

  private async resumeThreadById(
    runtime: RuntimeSession,
    threadId: string,
    workdir: string,
    model: string,
  ): Promise<string> {
    const response = (await this.sendRequest(runtime, 'thread/resume', {
      threadId,
      model,
      cwd: workdir,
      approvalPolicy: getApprovalPolicy(runtime.executionMode),
      sandbox: runtime.executionMode === 'unsafe' ? 'danger-full-access' : 'workspace-write',
    })) as {
      thread?: {
        id?: string;
      };
    };

    const resumedThreadId = response.thread?.id;
    if (!resumedThreadId) {
      throw new Error('Codex app-server did not return a thread id on thread/resume');
    }

    return resumedThreadId;
  }

  private createRuntime(
    prepared: PreparedSessionFiles,
    process: ChildProcessByStdio<null, Readable, Readable>,
    socket: WebSocket,
    readyzUrl: string,
  ): RuntimeSession {
    const runtime: RuntimeSession = {
      projectName: prepared.projectName,
      workdir: prepared.workdir,
      env: prepared.env,
      model: prepared.model,
      effort: prepared.effort,
      executionMode: prepared.executionMode,
      threadId: '',
      threadStatus: 'notLoaded',
      readyzUrl,
      process,
      socket,
      pendingRequests: new Map(),
      nextRequestId: 1,
      requestChain: Promise.resolve(),
      activeTurn: null,
    };

    socket.addEventListener('message', (event) => {
      const payload = typeof event.data === 'string' ? event.data : '';
      if (!payload) {
        return;
      }

      this.handleSocketMessage(runtime, payload);
    });

    socket.addEventListener('close', () => {
      runtime.threadStatus = 'systemError';
      this.logWarn(
        `[codex-session] local transport disconnected project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'}`,
      );
      if (this.runtimes.get(runtime.projectName) === runtime) {
        this.runtimes.delete(runtime.projectName);
      }
    });

    socket.addEventListener('error', () => {
      runtime.threadStatus = 'systemError';
      this.logWarn(
        `[codex-session] local transport error project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'}`,
      );
    });

    process.once('exit', (code) => {
      runtime.threadStatus = 'systemError';
      this.logWarn(
        `[codex-session] app-server process exited project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'} code=${code ?? 'null'}`,
      );
      if (this.runtimes.get(runtime.projectName) === runtime) {
        this.runtimes.delete(runtime.projectName);
      }

      for (const pending of runtime.pendingRequests.values()) {
        pending.reject(new Error(`Codex app-server exited unexpectedly (code=${code ?? 'null'})`));
      }
      runtime.pendingRequests.clear();

      if (runtime.activeTurn) {
        runtime.activeTurn.reject(
          new Error(`Codex app-server exited during active turn (code=${code ?? 'null'})`),
        );
        runtime.activeTurn = null;
      }
    });

    return runtime;
  }

  private async initialize(runtime: RuntimeSession): Promise<void> {
    await this.sendRequest(runtime, 'initialize', {
      clientInfo: {
        name: 'feishu-codex-bridger',
        title: 'Feishu Codex Bridger',
        version: '1.0.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    });

    this.sendNotification(runtime, 'initialized');
  }

  private async checkRuntimeHealth(runtime: RuntimeSession): Promise<{
    healthy: boolean;
    processAlive: boolean;
    socketOpen: boolean;
    readyzOk: boolean;
    reason: string;
  }> {
    const processAlive = runtime.process.exitCode === null && !runtime.process.killed;
    const socketOpen = runtime.socket.readyState === WebSocket.OPEN;
    const readyzOk = processAlive ? await checkReadyz(runtime.readyzUrl) : false;

    if (!processAlive) {
      return {
        healthy: false,
        processAlive,
        socketOpen,
        readyzOk,
        reason: 'app-server process is not running',
      };
    }

    if (!socketOpen) {
      return {
        healthy: false,
        processAlive,
        socketOpen,
        readyzOk,
        reason: 'local websocket transport is not open',
      };
    }

    if (!readyzOk) {
      return {
        healthy: false,
        processAlive,
        socketOpen,
        readyzOk,
        reason: 'app-server readyz endpoint is not responding',
      };
    }

    return {
      healthy: true,
      processAlive,
      socketOpen,
      readyzOk,
      reason: 'ok',
    };
  }

  private async tryAutoRecover(
    prepared: PreparedSessionFiles,
    runtime: RuntimeSession,
    failureMessage: string,
  ): Promise<{ runtime: RuntimeSession; mode: CodexSessionMode } | null> {
    const health = await this.checkRuntimeHealth(runtime);

    if (!health.healthy) {
      this.logWarn(
        `[codex-session] auto-recover restarting project=${prepared.projectName} thread=${runtime.threadId || '(uninitialized)'} reason=${health.reason} readyz=${health.readyzOk ? 'ok' : 'fail'} socket=${health.socketOpen ? 'open' : 'closed'} process=${health.processAlive ? 'alive' : 'dead'}`,
      );
      this.closeRuntime(runtime, 'auto_recover_restart');
      return this.ensureRuntime(prepared);
    }

    if (shouldAttemptAutoRecovery(failureMessage)) {
      this.logWarn(
        `[codex-session] auto-recover requested but runtime still healthy project=${prepared.projectName} thread=${runtime.threadId || '(uninitialized)'} failure=${failureMessage}`,
      );
    }

    return null;
  }

  private async startThread(
    runtime: RuntimeSession,
    workdir: string,
    model: string,
  ): Promise<string> {
    const response = (await this.sendRequest(runtime, 'thread/start', {
      model,
      cwd: workdir,
      approvalPolicy: getApprovalPolicy(runtime.executionMode),
      sandbox: runtime.executionMode === 'unsafe' ? 'danger-full-access' : 'workspace-write',
      persistExtendedHistory: true,
    })) as { thread?: { id?: string } };

    const threadId = response.thread?.id;
    if (!threadId) {
      throw new Error('Codex app-server did not return a thread id on thread/start');
    }

    return threadId;
  }

  private enqueueTurn(
    runtime: RuntimeSession,
    prompt: string,
    timeoutMs: number,
    onProgress?: (update: CodexProgressUpdate) => void,
  ): Promise<string> {
    const nextTurn = runtime.requestChain.then(() =>
      this.runTurn(runtime, prompt, timeoutMs, onProgress),
    );
    runtime.requestChain = nextTurn.then(
      () => undefined,
      () => undefined,
    );
    return nextTurn;
  }

  private async runTurn(
    runtime: RuntimeSession,
    prompt: string,
    timeoutMs: number,
    onProgress?: (update: CodexProgressUpdate) => void,
  ): Promise<string> {
    const response = (await this.sendRequest(runtime, 'turn/start', {
      threadId: runtime.threadId,
      input: [
        {
          type: 'text',
          text: prompt,
        },
      ],
      cwd: runtime.workdir,
      approvalPolicy: getApprovalPolicy(runtime.executionMode),
      model: runtime.model,
      effort: runtime.effort,
      sandboxPolicy:
        runtime.executionMode === 'unsafe'
          ? {
              type: 'dangerFullAccess',
            }
          : {
              type: 'workspaceWrite',
              writableRoots: [runtime.workdir],
              networkAccess: true,
            },
    })) as { turn?: { id?: string } };

    const turnId = response.turn?.id;
    if (!turnId) {
      throw new Error('Codex app-server did not return a turn id on turn/start');
    }

    const tracker: ActiveTurnTracker = {
      turnId,
      output: '',
      agentMessageItemId: null,
      reasoningItemId: null,
      reasoningSummaryText: '',
      agentMessageText: '',
      lastProgressText: '',
      upstreamRetryCount: 0,
      upstreamRetryReasons: [],
      onProgress,
      resolve: () => undefined,
      reject: () => undefined,
    };

    const completionPromise = new Promise<TurnCompletion>((resolvePromise, rejectPromise) => {
      tracker.resolve = resolvePromise;
      tracker.reject = rejectPromise;
      runtime.activeTurn = tracker;
      runtime.threadStatus = 'active';
    });

    let completion: TurnCompletion;
    try {
      completion = await this.withTimeout(completionPromise, timeoutMs, async () => {
        try {
          await this.sendRequest(runtime, 'turn/interrupt', {
            threadId: runtime.threadId,
            turnId,
          });
        } catch (error) {
          this.logWarn(
            `[codex-session] interrupt failed project=${runtime.projectName} turn=${turnId} error=${extractErrorMessage(error)}`,
          );
        }
      });
    } finally {
      runtime.activeTurn = null;
      if (runtime.threadId) {
        runtime.threadStatus = 'idle';
      } else {
        runtime.threadStatus = 'notLoaded';
      }
    }

    if (completion.status === 'failed') {
      throw new Error(completion.errorMessage ?? 'Codex turn failed');
    }

    if (completion.status === 'interrupted') {
      throw new Error('Codex turn was interrupted');
    }

    if (tracker.upstreamRetryCount > 0) {
      this.logInfo(
        `[codex-session] upstream recovered project=${runtime.projectName} thread=${runtime.threadId} turn=${turnId} retries=${tracker.upstreamRetryCount} reasons=${tracker.upstreamRetryReasons.join(' | ')}`,
      );
    }

    return tracker.output.trim();
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    onTimeout: () => Promise<void>,
  ): Promise<T> {
    let timeoutHandle: NodeJS.Timeout | undefined;

    return new Promise<T>((resolvePromise, rejectPromise) => {
      timeoutHandle = setTimeout(() => {
        void onTimeout().finally(() => {
          rejectPromise(new Error('Codex call timed out'));
        });
      }, timeoutMs);

      promise.then(
        (value) => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }
          resolvePromise(value);
        },
        (error) => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }
          rejectPromise(error);
        },
      );
    });
  }

  private async sendRequest(
    runtime: RuntimeSession,
    method: string,
    params?: unknown,
  ): Promise<unknown> {
    const id = runtime.nextRequestId++;

    const message: JsonRpcRequestMessage = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolvePromise, rejectPromise) => {
      runtime.pendingRequests.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
      });

      try {
        runtime.socket.send(JSON.stringify(message));
      } catch (error) {
        runtime.pendingRequests.delete(id);
        rejectPromise(error instanceof Error ? error : new Error('failed to send JSON-RPC request'));
      }
    });
  }

  private sendNotification(runtime: RuntimeSession, method: string, params?: unknown): void {
    const message: JsonRpcNotificationOnlyMessage = {
      jsonrpc: '2.0',
      method,
      params,
    };

    runtime.socket.send(JSON.stringify(message));
  }

  private emitProgress(tracker: ActiveTurnTracker, update: CodexProgressUpdate): void {
    const text = update.text.trim();
    if (!text || !tracker.onProgress) {
      return;
    }

    const dedupeKey = `${update.source}:${text}`;
    if (dedupeKey === tracker.lastProgressText) {
      return;
    }

    tracker.lastProgressText = dedupeKey;
    this.logInfo(
      `[codex-progress] turn=${tracker.turnId} source=${update.source} chars=${text.length} preview=${JSON.stringify(previewProgressText(text))}`,
    );
    try {
      tracker.onProgress({
        source: update.source,
        text,
      });
    } catch (error) {
      this.logWarn(`[codex-session] progress callback failed error=${extractErrorMessage(error)}`);
    }
  }

  private handleSocketMessage(runtime: RuntimeSession, payload: string): void {
    const message = safeJsonParse(payload) as
      | JsonRpcResponseMessage
      | JsonRpcNotificationMessage
      | (JsonRpcNotificationMessage & { id: number })
      | null;

    if (!message) {
      return;
    }

    if (isJsonRpcResponseMessage(message)) {
      const pending = runtime.pendingRequests.get(message.id);
      if (!pending) {
        return;
      }

      runtime.pendingRequests.delete(message.id);

      if ('error' in message && message.error) {
        pending.reject(new Error(message.error.message));
        return;
      }

      pending.resolve(message.result);
      return;
    }

    if ('method' in message && 'id' in message) {
      void this.handleServerRequest(runtime, message.id, message.method, message.params);
      return;
    }

    if ('method' in message) {
      this.handleNotification(runtime, message.method, message.params);
    }
  }

  private async handleServerRequest(
    runtime: RuntimeSession,
    id: number,
    method: string,
    params: unknown,
  ): Promise<void> {
    let result: unknown;
    let error: { code: number; message: string } | null = null;

    switch (method) {
      case 'item/commandExecution/requestApproval':
        result = {
          decision: runtime.executionMode === 'unsafe' ? 'acceptForSession' : 'decline',
        };
        break;
      case 'item/fileChange/requestApproval':
        result = {
          decision: runtime.executionMode === 'unsafe' ? 'acceptForSession' : 'decline',
        };
        break;
      case 'applyPatchApproval':
      case 'execCommandApproval':
        result = {
          decision: runtime.executionMode === 'unsafe' ? 'approved_for_session' : 'denied',
        };
        break;
      case 'item/permissions/requestApproval':
        result =
          runtime.executionMode === 'unsafe'
            ? { permissions: {}, scope: 'session' }
            : { permissions: {}, scope: 'turn' };
        break;
      default:
        error = {
          code: -32601,
          message: `unsupported server request: ${method}`,
        };
        this.logWarn(
          `[codex-session] unsupported server request project=${runtime.projectName} method=${method}`,
        );
        break;
    }

    const response = error
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result };

    try {
      runtime.socket.send(JSON.stringify(response));
    } catch (sendError) {
      this.logWarn(
        `[codex-session] failed to answer server request project=${runtime.projectName} method=${method} error=${extractErrorMessage(sendError)}`,
      );
    }
  }

  private handleNotification(runtime: RuntimeSession, method: string, params: unknown): void {
    switch (method) {
      case 'thread/status/changed': {
        const notification = params as {
          threadId?: string;
          status?: { type?: string };
        };

        if (
          notification.threadId === runtime.threadId &&
          notification.status &&
          typeof notification.status.type === 'string' &&
          (notification.status.type === 'notLoaded' ||
            notification.status.type === 'idle' ||
            notification.status.type === 'systemError' ||
            notification.status.type === 'active')
        ) {
          runtime.threadStatus = notification.status.type;
        }
        break;
      }
      case 'item/started': {
        const notification = params as {
          item?: { id?: string; type?: string };
        };

        if (!runtime.activeTurn || !notification.item?.type) {
          break;
        }

        this.logInfo(
          `[codex-progress] event=item/started project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'} turn=${runtime.activeTurn.turnId} type=${notification.item.type} itemId=${notification.item.id ?? '(none)'}`,
        );

        if (notification.item.type === 'agentMessage' && notification.item.id) {
          runtime.activeTurn.agentMessageItemId = notification.item.id;
        }

        if (notification.item.type === 'reasoning' && notification.item.id) {
          runtime.activeTurn.reasoningItemId = notification.item.id;
        }

        if (!runtime.activeTurn.reasoningSummaryText && !runtime.activeTurn.agentMessageText) {
          const statusText = formatStartedStatus(notification.item.type);
          if (statusText) {
            this.emitProgress(runtime.activeTurn, {
              source: 'status',
              text: statusText,
            });
          }
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta': {
        const notification = params as {
          itemId?: string;
          delta?: string;
        };

        this.logInfo(
          `[codex-progress] event=item/reasoning/summaryTextDelta project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'} turn=${runtime.activeTurn?.turnId ?? '(none)'} itemId=${notification.itemId ?? '(none)'} chars=${typeof notification.delta === 'string' ? notification.delta.length : 0} preview=${JSON.stringify(previewProgressText(notification.delta ?? ''))}`,
        );

        if (
          runtime.activeTurn &&
          notification.itemId &&
          notification.itemId === runtime.activeTurn.reasoningItemId &&
          typeof notification.delta === 'string'
        ) {
          runtime.activeTurn.reasoningSummaryText += notification.delta;
          this.emitProgress(runtime.activeTurn, {
            source: 'reasoning_summary',
            text: runtime.activeTurn.reasoningSummaryText,
          });
        }
        break;
      }
      case 'item/agentMessage/delta': {
        const notification = params as {
          itemId?: string;
          delta?: string;
        };

        this.logInfo(
          `[codex-progress] event=item/agentMessage/delta project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'} turn=${runtime.activeTurn?.turnId ?? '(none)'} itemId=${notification.itemId ?? '(none)'} chars=${typeof notification.delta === 'string' ? notification.delta.length : 0} preview=${JSON.stringify(previewProgressText(notification.delta ?? ''))}`,
        );

        if (
          runtime.activeTurn &&
          notification.itemId &&
          notification.itemId === runtime.activeTurn.agentMessageItemId &&
          typeof notification.delta === 'string'
        ) {
          runtime.activeTurn.output += notification.delta;
          runtime.activeTurn.agentMessageText += notification.delta;
          if (!runtime.activeTurn.reasoningSummaryText) {
            this.emitProgress(runtime.activeTurn, {
              source: 'agent_message',
              text: runtime.activeTurn.agentMessageText,
            });
          }
        }
        break;
      }
      case 'item/completed': {
        const notification = params as {
          item?: { id?: string; type?: string; text?: string };
        };

        this.logInfo(
          `[codex-progress] event=item/completed project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'} turn=${runtime.activeTurn?.turnId ?? '(none)'} type=${notification.item?.type ?? '(none)'} itemId=${notification.item?.id ?? '(none)'}`,
        );

        if (
          runtime.activeTurn &&
          notification.item?.type === 'agentMessage' &&
          notification.item.id === runtime.activeTurn.agentMessageItemId &&
          typeof notification.item.text === 'string'
        ) {
          runtime.activeTurn.output = notification.item.text;
        }
        break;
      }
      case 'turn/completed': {
        const notification = params as {
          turn?: { id?: string; status?: string; error?: { message?: string } | null };
        };

        this.logInfo(
          `[codex-progress] event=turn/completed project=${runtime.projectName} thread=${runtime.threadId || '(uninitialized)'} turn=${notification.turn?.id ?? '(none)'} status=${notification.turn?.status ?? '(none)'} error=${JSON.stringify(notification.turn?.error?.message ?? '')}`,
        );

        if (runtime.activeTurn && notification.turn?.id === runtime.activeTurn.turnId) {
          const completion: TurnCompletion = {
            status: notification.turn.status ?? 'completed',
            errorMessage: notification.turn.error?.message,
          };
          runtime.activeTurn.resolve(completion);
        }
        break;
      }
      case 'error': {
        const notification = params as {
          threadId?: string;
          turnId?: string;
          willRetry?: boolean;
          error?: {
            message?: string;
            codexErrorInfo?: unknown;
            additionalDetails?: string | null;
          } | null;
        };

        const message = notification.error?.message ?? 'unknown error';
        const codexError = formatCodexErrorInfo(notification.error?.codexErrorInfo);
        const details = notification.error?.additionalDetails?.trim();
        const reason = summarizeRetryMessage(message);

        if (
          runtime.activeTurn &&
          notification.turnId === runtime.activeTurn.turnId &&
          notification.threadId === runtime.threadId &&
          notification.willRetry
        ) {
          runtime.activeTurn.upstreamRetryCount += 1;
          runtime.activeTurn.upstreamRetryReasons.push(
            details ? `${reason}; ${codexError}; ${details}` : `${reason}; ${codexError}`,
          );

          this.logInfo(
            `[codex-session] upstream retry project=${runtime.projectName} thread=${runtime.threadId} turn=${notification.turnId} retry=${runtime.activeTurn.upstreamRetryCount} reason=${reason} codexError=${codexError}${details ? ` details=${details}` : ''}`,
          );
          this.emitProgress(runtime.activeTurn, {
            source: 'status',
            text: `Retrying upstream connection... (${runtime.activeTurn.upstreamRetryCount})`,
          });
          break;
        }

        this.logWarn(
          `[codex-session] upstream error project=${runtime.projectName} thread=${notification.threadId ?? runtime.threadId} turn=${notification.turnId ?? '(unknown)'} willRetry=${notification.willRetry === true ? 'true' : 'false'} message=${message} codexError=${codexError}${details ? ` details=${details}` : ''}`,
        );
        break;
      }
      case 'turn/started':
      case 'thread/started':
      case 'thread/tokenUsage/updated':
      case 'serverRequest/resolved':
        break;
      default:
        break;
    }
  }

  private closeRuntime(runtime: RuntimeSession, reason: string): void {
    this.runtimes.delete(runtime.projectName);

    try {
      runtime.socket.close();
    } catch {
      // ignore close errors during shutdown
    }

    for (const pending of runtime.pendingRequests.values()) {
      pending.reject(new Error(`Codex session closed: ${reason}`));
    }
    runtime.pendingRequests.clear();

    if (runtime.activeTurn) {
      runtime.activeTurn.reject(new Error(`Codex session closed: ${reason}`));
      runtime.activeTurn = null;
    }

    if (!runtime.process.killed) {
      runtime.process.kill();
    }
  }
}

export const codexSessionManager = new CodexSessionManager();

export function getCodexSessionStatus(projectName: string, workdir: string): CodexSessionStatus {
  return codexSessionManager.getStatus(projectName, workdir);
}

export async function getCodexRuntimeHealth(
  projectName: string,
  workdir: string,
): Promise<CodexRuntimeHealth> {
  return codexSessionManager.getRuntimeHealth(projectName, workdir);
}

export async function runCodexSession(
  params: RunCodexSessionParams,
): Promise<RunCodexSessionResult> {
  return codexSessionManager.runPrompt(params);
}

export function resetCodexSession(projectName: string, reason: string): void {
  codexSessionManager.resetProject(projectName, reason);
}

export async function interruptCodexSession(
  projectName: string,
  workdir: string,
): Promise<CodexInterruptResult> {
  return codexSessionManager.interruptProject(projectName, workdir);
}

export async function listCodexThreads(
  projectName: string,
  workdir: string,
  model: string,
  effort: string,
  executionMode: 'safe' | 'unsafe',
  limit = 10,
): Promise<CodexThreadListItem[]> {
  return codexSessionManager.listThreads(
    projectName,
    workdir,
    model,
    effort,
    executionMode,
    limit,
  );
}

export async function resumeCodexThread(
  projectName: string,
  workdir: string,
  model: string,
  effort: string,
  executionMode: 'safe' | 'unsafe',
  threadId: string,
): Promise<CodexResumeResult> {
  return codexSessionManager.resumeThread(
    projectName,
    workdir,
    model,
    effort,
    executionMode,
    threadId,
  );
}

export async function startNewCodexThread(
  projectName: string,
  workdir: string,
  model: string,
  effort: string,
  executionMode: 'safe' | 'unsafe',
): Promise<CodexStartThreadResult> {
  return codexSessionManager.startNewThread(
    projectName,
    workdir,
    model,
    effort,
    executionMode,
  );
}

export async function setCodexThreadName(
  projectName: string,
  workdir: string,
  name: string,
): Promise<CodexSetThreadNameResult> {
  return codexSessionManager.setThreadName(projectName, workdir, name);
}

export async function listLoadedCodexThreads(
  projectName: string,
  workdir: string,
  model: string,
  effort: string,
  executionMode: 'safe' | 'unsafe',
): Promise<CodexLoadedThreadItem[]> {
  return codexSessionManager.listLoadedThreads(
    projectName,
    workdir,
    model,
    effort,
    executionMode,
  );
}
