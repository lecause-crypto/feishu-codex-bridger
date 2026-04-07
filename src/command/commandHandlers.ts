import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

import {
  getDefaultThreadStartMode,
  formatModelProfileNames,
  formatProjectNames,
  getModelProfileConfig,
  getProjectConfig,
} from '../config/projects';
import {
  getAppState,
  recordCodexInteraction,
  setCurrentExecutionMode,
  setCurrentModelProfile,
  setCurrentProject,
  syncCurrentProjectFromConfig,
} from '../state/appState';
import type { ParsedCommand } from '../message/messageParser';
import { runPowerShell } from './commandRunner';
import {
  getCodexRuntimeHealth,
  interruptCodexSession,
  getCodexSessionStatus,
  listCodexThreads,
  listLoadedCodexThreads,
  resumeCodexThread,
  setCodexThreadName,
  startNewCodexThread,
  resetCodexSession,
} from './codexSessionManager';
import { runCodexCli, type CodexProgressUpdate } from './codexRunner';

const MAX_CODEX_CHARS = 3000;
const MAX_READ_LINES = 120;
const MAX_READ_CHARS = 8000;
const MAX_TREE_ITEMS = 20;
const CODEX_TIMEOUT_MS = 300_000;
const MIN_CODEX_PROMPT_CHARS = 5;

type ExecutionMode = 'safe' | 'unsafe';
export interface CommandHooks {
  onCodexProgress?: (update: CodexProgressUpdate) => void;
}

interface SessionListCacheEntry {
  projectName: string;
  workdir: string;
  threads: Array<{
    id: string;
    title: string;
  }>;
}

let lastSessionList: SessionListCacheEntry | null = null;
let pendingBridgeRestart = false;

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function formatTimestamp(value: string | null): string {
  if (!value) {
    return '(unknown)';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleString('zh-CN', {
    hour12: false,
  });
}

function truncateText(text: string, maxChars: number): string {
  const normalized = normalizeText(text);

  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, maxChars).trimEnd()}\n... [truncated]`;
}

function formatKnownProjects(): string {
  return `Available projects: ${formatProjectNames()}`;
}

function formatKnownModelProfiles(): string {
  return `Available model profiles: ${formatModelProfileNames()}`;
}

function formatHelp(): string {
  return [
    'Available commands:',
    '/ping - Check whether the bot is online',
    '/status - Show current project, workdir, model profile, exec mode, and runtime state',
    '/use <name> - Switch current project',
    '/model <name> - Switch current Codex model profile',
    '/execmode <safe|unsafe> - Switch execution approval/sandbox level',
    '/ls - List the first 20 files or directories in the current workdir',
    '/tree - Show a top-level directory summary',
    '/read <path> - Read a file inside the current project',
    '/health - Show Codex app-server health',
    '/threads - List historical Codex threads for the current workdir',
    '/threads loaded - List thread IDs currently loaded in app-server memory',
    '/thread <index|0|new> - Resume one thread from /threads, or start a new thread',
    '/name <title> - Set or update the current thread name',
    '/codex <prompt> - Run a Codex turn',
    '/cancel - Interrupt the current Codex turn',
    '/reset - Restart the entire bridge process',
    '/help - Show this help',
    '',
    formatKnownProjects(),
    formatKnownModelProfiles(),
  ].join('\n');
}

async function formatStatus(): Promise<string> {
  const state = getAppState();
  const modelProfile = getModelProfileConfig(state.currentModelProfile);
  const codexSession = getCodexSessionStatus(state.currentProject, state.currentWorkdir);
  const lines = [
    `Project       : ${state.currentProject}`,
    `Workdir       : ${state.currentWorkdir}`,
    `Model         : ${state.currentModelProfile}${modelProfile ? ` (${modelProfile.model}, ${modelProfile.reasoningEffort})` : ''}`,
    `ExecMode      : ${state.currentExecutionMode}`,
    `Thread        : ${codexSession.threadId ?? '(none)'}`,
    `Thread Status : ${codexSession.threadStatus}`,
  ];

  if (
    codexSession.threadStatus === 'notLoaded' &&
    modelProfile
  ) {
    const threadStartMode = getDefaultThreadStartMode();
    if (threadStartMode === 'new') {
      lines.push('Thread Next   : start a new thread');
    } else {
      const threads = await listCodexThreads(
        state.currentProject,
        state.currentWorkdir,
        modelProfile.model,
        modelProfile.reasoningEffort,
        state.currentExecutionMode,
        1,
      );

      if (threads.length > 0) {
        lines.push(`Thread Next   : resume ${threads[0].id}`);
      } else {
        lines.push('Thread Next   : start a new thread (no historical thread found)');
      }
    }
  }

  return lines.join('\n');
}

function formatUseUsage(): string {
  return ['Usage: /use <name>', formatKnownProjects()].join('\n');
}

function formatModelUsage(): string {
  return ['Usage: /model <name>', formatKnownModelProfiles()].join('\n');
}

function formatExecModeUsage(): string {
  return 'Usage: /execmode <safe|unsafe>';
}

function formatReadUsage(): string {
  return 'Usage: /read <path>';
}

function formatNameUsage(): string {
  return 'Usage: /name <title>';
}

function resolvePathInsideWorkdir(workdir: string, inputPath: string): string | null {
  const targetPath = resolve(workdir, inputPath.trim());
  const relativePath = relative(workdir, targetPath);

  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return null;
  }

  return targetPath;
}

function formatNumberedLines(lines: string[]): string {
  return lines
    .map((line, index) => `${String(index + 1).padStart(4, ' ')} | ${line}`)
    .join('\n');
}

async function handleUse(args: string[]): Promise<string> {
  const previousState = getAppState();
  const rawName = args[0]?.trim().toLowerCase();

  if (!rawName) {
    return formatUseUsage();
  }

  const project = getProjectConfig(rawName);
  if (!project) {
    return [`Unknown project: ${args[0]}`, formatKnownProjects()].join('\n');
  }

  if (!existsSync(project.workdir)) {
    return [
      `Project path does not exist: ${project.workdir}`,
      'Please update the workdir in projects.yaml to a real local path.',
    ].join('\n');
  }

  if (previousState.currentProject !== project.name) {
    resetCodexSession(previousState.currentProject, 'project_switch');
  }

  setCurrentProject(project.name);

  return [`Project switched to: ${project.name}`, `Current workdir: ${project.workdir}`].join('\n');
}

async function handleModel(args: string[]): Promise<string> {
  const state = getAppState();
  const rawName = args[0]?.trim().toLowerCase();

  if (!rawName) {
    return formatModelUsage();
  }

  const modelProfile = getModelProfileConfig(rawName);
  if (!modelProfile) {
    return [`Unknown model profile: ${args[0]}`, formatKnownModelProfiles()].join('\n');
  }

  if (state.currentModelProfile !== modelProfile.name) {
    resetCodexSession(state.currentProject, 'model_profile_switch');
  }

  setCurrentModelProfile(modelProfile.name);

  return [
    `Model profile switched to: ${modelProfile.name}`,
    `model: ${modelProfile.model}`,
    `effort: ${modelProfile.reasoningEffort}`,
  ].join('\n');
}

async function handleMode(args: string[]): Promise<string> {
  const state = getAppState();
  const rawMode = args[0]?.trim().toLowerCase();

  if (!rawMode) {
    return formatExecModeUsage();
  }

  if (rawMode !== 'safe' && rawMode !== 'unsafe') {
    return ['Unknown execution mode.', formatExecModeUsage()].join('\n');
  }

  const nextMode = rawMode as ExecutionMode;

  if (state.currentExecutionMode !== nextMode) {
    resetCodexSession(state.currentProject, 'execution_mode_switch');
  }

  setCurrentExecutionMode(nextMode);

  return [
    `Execution mode switched to: ${nextMode}`,
    nextMode === 'unsafe'
      ? 'Warning: unsafe mode enables danger-full-access and auto-approves Codex requests for this session.'
      : 'Safe mode restored: workspace-write sandbox and approval denials are active again.',
  ].join('\n');
}

async function handleLs(): Promise<string> {
  const state = getAppState();

  if (!existsSync(state.currentWorkdir)) {
    return [
      `Current workdir does not exist: ${state.currentWorkdir}`,
      'Use /use to switch to an existing directory or update projects.yaml.',
    ].join('\n');
  }

  const result = await runPowerShell('Get-ChildItem -Force -Name | Select-Object -First 20', {
    cwd: state.currentWorkdir,
    timeoutMs: 10_000,
  });

  if (result.spawnError) {
    return `Directory read failed: ${result.spawnError}`;
  }

  if (result.timedOut) {
    return 'Directory read failed: command timed out';
  }

  if (result.exitCode !== 0) {
    const message = firstLine(result.stderr) || `exit code ${result.exitCode ?? 'unknown'}`;
    return `Directory read failed: ${message}`;
  }

  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  return lines.length > 0 ? lines.join('\n') : '(current directory is empty)';
}

async function handleTree(): Promise<string> {
  const state = getAppState();

  if (!existsSync(state.currentWorkdir)) {
    return `Current workdir does not exist: ${state.currentWorkdir}`;
  }

  const result = await runPowerShell(
    [
      'Get-ChildItem -Force |',
      'Sort-Object @{Expression={$_.PSIsContainer};Descending=$true}, Name |',
      `Select-Object -First ${MAX_TREE_ITEMS} |`,
      'ForEach-Object {',
      '  if ($_.PSIsContainer) { "[D] $($_.Name)" } else { "[F] $($_.Name)" }',
      '}',
    ].join(' '),
    {
      cwd: state.currentWorkdir,
      timeoutMs: 10_000,
    },
  );

  if (result.spawnError) {
    return `Directory summary failed: ${result.spawnError}`;
  }

  if (result.timedOut) {
    return 'Directory summary failed: command timed out';
  }

  if (result.exitCode !== 0) {
    const message = firstLine(result.stderr) || `exit code ${result.exitCode ?? 'unknown'}`;
    return `Directory summary failed: ${message}`;
  }

  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return '(current directory is empty)';
  }

  return ['Top-level directory summary:', ...lines].join('\n');
}

async function handleRead(args: string[]): Promise<string> {
  const state = getAppState();
  const rawPath = args.join(' ').trim();

  if (!rawPath) {
    return formatReadUsage();
  }

  const targetPath = resolvePathInsideWorkdir(state.currentWorkdir, rawPath);
  if (!targetPath) {
    return 'The path is outside the current project directory.';
  }

  if (!existsSync(targetPath)) {
    return `File does not exist: ${rawPath}`;
  }

  const stats = statSync(targetPath);
  if (!stats.isFile()) {
    return `Not a file: ${rawPath}`;
  }

  const content = readFileSync(targetPath, 'utf8');
  const lines = normalizeText(content).split('\n');
  const visibleLines = lines.slice(0, MAX_READ_LINES);
  const numberedContent = formatNumberedLines(visibleLines);
  const truncated = lines.length > MAX_READ_LINES;
  const relativePath = relative(state.currentWorkdir, targetPath);
  const header = [
    `File: ${relativePath}`,
    `Lines: ${Math.min(lines.length, MAX_READ_LINES)}/${lines.length}`,
    truncated ? `Truncated to the first ${MAX_READ_LINES} lines` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return truncateText([header, numberedContent].join('\n'), MAX_READ_CHARS);
}

async function handleCodex(args: string[], hooks?: CommandHooks): Promise<string> {
  const state = getAppState();
  const prompt = args.join(' ').trim();

  if (Array.from(prompt).length < MIN_CODEX_PROMPT_CHARS) {
    return `Your message is too short. Please enter at least ${MIN_CODEX_PROMPT_CHARS} characters.`;
  }

  const modelProfile = getModelProfileConfig(state.currentModelProfile);
  if (!modelProfile) {
    return `Model profile is not configured: ${state.currentModelProfile}`;
  }

  const result = await runCodexCli({
    projectName: state.currentProject,
    cwd: state.currentWorkdir,
    prompt,
    timeoutMs: CODEX_TIMEOUT_MS,
    model: modelProfile.model,
    effort: modelProfile.reasoningEffort,
    executionMode: state.currentExecutionMode,
    threadStartMode: getDefaultThreadStartMode(),
    onProgress: hooks?.onCodexProgress,
  });

  if (result.spawnError) {
    if (result.spawnError === 'Codex call cancelled') {
      return 'Codex task cancelled.';
    }
    return `Codex call failed: ${result.spawnError}`;
  }

  if (result.timedOut) {
    return 'Codex call timed out. Please shorten the prompt or try again later.';
  }

  if (result.exitCode !== 0) {
    const message = firstLine(result.stderr) || `exit code ${result.exitCode ?? 'unknown'}`;
    return `Codex execution failed: ${message}`;
  }

  const output = normalizeText(result.output ?? result.stdout);
  if (!output) {
    return 'Codex returned no usable output.';
  }

  recordCodexInteraction(prompt, output);
  return truncateText(output, MAX_CODEX_CHARS);
}

async function handleHealth(): Promise<string> {
  const state = getAppState();
  const health = await getCodexRuntimeHealth(state.currentProject, state.currentWorkdir);

  return [
    `Runtime  : ${health.hasRuntime ? 'running' : 'stopped'}`,
    `Process  : ${health.processAlive ? 'alive' : 'dead'}`,
    `Socket   : ${health.socketOpen ? 'open' : 'closed'}`,
    `Readyz   : ${health.readyzOk ? 'ok' : 'fail'}`,
    `Reason   : ${health.reason}`,
  ].join('\n');
}

async function handleSessions(): Promise<string> {
  const state = getAppState();
  const modelProfile = getModelProfileConfig(state.currentModelProfile);

  if (!modelProfile) {
    return `Model profile is not configured: ${state.currentModelProfile}`;
  }

  const threads = await listCodexThreads(
    state.currentProject,
    state.currentWorkdir,
    modelProfile.model,
    modelProfile.reasoningEffort,
    state.currentExecutionMode,
    10,
  );

  if (threads.length === 0) {
    lastSessionList = {
      projectName: state.currentProject,
      workdir: state.currentWorkdir,
      threads: [],
    };
    return [
      `No historical Codex threads found for: ${state.currentWorkdir}`,
      'This list is filtered by the current project workdir.',
    ].join('\n');
  }

  lastSessionList = {
    projectName: state.currentProject,
    workdir: state.currentWorkdir,
    threads: threads.map((thread) => ({
      id: thread.id,
      title: thread.title,
    })),
  };

  const lines = threads.map((thread, index) => {
    const primaryTime = thread.updatedAt ?? thread.createdAt;
    const parts = [
      `${index + 1}. ${thread.title}`,
      `id=${thread.id}`,
      `time=${formatTimestamp(primaryTime)}`,
      thread.updatedAt && thread.createdAt ? `created=${formatTimestamp(thread.createdAt)}` : '',
      thread.status ? `status=${thread.status}` : '',
      `preview=${thread.preview}`,
    ].filter(Boolean);

    return parts.join('\n');
  });

  return [
    `Historical Codex threads for: ${state.currentWorkdir}`,
    '0. start a new thread',
    ...lines,
  ].join('\n\n');
}

async function handleLoadedThreads(): Promise<string> {
  const state = getAppState();
  const modelProfile = getModelProfileConfig(state.currentModelProfile);

  if (!modelProfile) {
    return `Model profile is not configured: ${state.currentModelProfile}`;
  }

  const [threads, health] = await Promise.all([
    listLoadedCodexThreads(
      state.currentProject,
      state.currentWorkdir,
      modelProfile.model,
      modelProfile.reasoningEffort,
      state.currentExecutionMode,
    ),
    getCodexRuntimeHealth(state.currentProject, state.currentWorkdir),
  ]);

  if (threads.length === 0) {
    return [
      `No loaded threads in memory for: ${state.currentWorkdir}`,
      'Loaded threads are in-memory only and may be empty after restart.',
    ].join('\n');
  }

  const lines = threads.map((thread, index) => {
    const currentMark = health.threadId === thread.id ? ' (current)' : '';
    const namedSuffix = thread.title ? ` - ${thread.title}` : '';
    return `${index + 1}. ${thread.id}${currentMark}${namedSuffix}`;
  });

  return [
    `Loaded threads in memory for: ${state.currentWorkdir}`,
    ...lines,
  ].join('\n');
}

async function handleSession(args: string[]): Promise<string> {
  const state = getAppState();
  const rawIndex = args[0]?.trim();
  const modelProfile = getModelProfileConfig(state.currentModelProfile);

  if (!rawIndex) {
    return 'Usage: /thread <index|0|new>';
  }

  if (!modelProfile) {
    return `Model profile is not configured: ${state.currentModelProfile}`;
  }

  if (rawIndex.toLowerCase() === 'new' || rawIndex === '0') {
    const started = await startNewCodexThread(
      state.currentProject,
      state.currentWorkdir,
      modelProfile.model,
      modelProfile.reasoningEffort,
      state.currentExecutionMode,
    );

    return [
      'Started a new thread.',
      `thread=${started.threadId}`,
      'Subsequent Codex messages will continue in this new thread.',
    ].join('\n');
  }

  const index = Number(rawIndex);
  if (!Number.isInteger(index) || index < 1) {
    return 'Usage: /thread <index|0|new>';
  }

  if (
    !lastSessionList ||
    lastSessionList.projectName !== state.currentProject ||
    lastSessionList.workdir !== state.currentWorkdir
  ) {
    return 'Please run /threads first for the current project, then choose one index with /thread <index>.';
  }

  const selected = lastSessionList.threads[index - 1];
  if (!selected) {
    return `Session index out of range. Available: 1-${lastSessionList.threads.length}`;
  }

  const resumed = await resumeCodexThread(
    state.currentProject,
    state.currentWorkdir,
    modelProfile.model,
    modelProfile.reasoningEffort,
    state.currentExecutionMode,
    selected.id,
  );

  return [
    `Resumed thread ${index}.`,
    `thread=${resumed.threadId}`,
    `title=${resumed.title ?? selected.title}`,
    'Subsequent Codex messages will continue in this thread.',
  ].join('\n');
}

async function handleName(args: string[]): Promise<string> {
  const state = getAppState();
  const title = args.join(' ').trim();

  if (!title) {
    return formatNameUsage();
  }

  const status = getCodexSessionStatus(state.currentProject, state.currentWorkdir);
  if (!status.threadId) {
    return 'No active thread is currently bound. Start or resume a thread first.';
  }

  const renamed = await setCodexThreadName(
    state.currentProject,
    state.currentWorkdir,
    title,
  );

  return [
    'Thread name updated.',
    `thread=${renamed.threadId}`,
    `name=${renamed.name}`,
  ].join('\n');
}

async function handleCancel(): Promise<string> {
  const state = getAppState();
  const result = await interruptCodexSession(state.currentProject, state.currentWorkdir);
  return result.message;
}

async function handleReset(): Promise<string> {
  pendingBridgeRestart = true;
  return 'Bridge is restarting...';
}

export function consumePendingBridgeRestart(): boolean {
  if (!pendingBridgeRestart) {
    return false;
  }

  pendingBridgeRestart = false;
  return true;
}

export async function handleCommand(command: ParsedCommand, hooks?: CommandHooks): Promise<string> {
  syncCurrentProjectFromConfig();

  switch (command.name) {
    case 'ping':
      return 'pong';
    case 'status':
      return formatStatus();
    case 'use':
      return handleUse(command.args);
    case 'model':
      return handleModel(command.args);
    case 'mode':
      return handleMode(command.args);
    case 'execmode':
      return handleMode(command.args);
    case 'ls':
      return handleLs();
    case 'tree':
      return handleTree();
    case 'read':
      return handleRead(command.args);
    case 'health':
      return handleHealth();
    case 'threads':
      if (command.args[0]?.toLowerCase() === 'loaded') {
        return handleLoadedThreads();
      }
      return handleSessions();
    case 'thread':
      return handleSession(command.args);
    case 'name':
      return handleName(command.args);
    case 'codex':
      return handleCodex(command.args, hooks);
    case 'cancel':
      return handleCancel();
    case 'reset':
      return handleReset();
    case 'help':
      return formatHelp();
    default:
      return [`Unknown command: /${command.name}`, 'Please enter /help to see available commands.'].join('\n');
  }
}
