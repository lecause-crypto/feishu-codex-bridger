import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { runPowerShell } from './commandRunner';
import type { CodexSessionMode } from './codexSessionManager';

export interface RunCodexExecFallbackOptions {
  projectName: string;
  cwd: string;
  prompt: string;
  timeoutMs: number;
}

export interface RunCodexExecFallbackResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
  output: string;
  sessionMode: CodexSessionMode;
}

const SESSION_ROOT = resolve(process.cwd(), '.codex-sessions');

function escapeSingleQuotedPowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function trimOutput(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function getProjectHome(projectName: string): string {
  return join(
    SESSION_ROOT,
    projectName.replace(/[^a-zA-Z0-9_-]/g, '_'),
    'home',
  );
}

function ensureProjectDirectories(projectName: string): void {
  mkdirSync(getProjectHome(projectName), { recursive: true });
}

function resolveCodexExecutable(): string {
  const base = process.env.APPDATA ?? '';
  const candidates = [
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
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error('codex.exe not found in local npm installation');
}

function buildColdStartScript(codexCmd: string, cwd: string, outputFile: string, prompt: string): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$codexCmd = ${escapeSingleQuotedPowerShell(codexCmd)}`,
    `& $codexCmd exec --full-auto --skip-git-repo-check --cd ${escapeSingleQuotedPowerShell(cwd)} --output-last-message ${escapeSingleQuotedPowerShell(outputFile)} -c windows.sandbox=${escapeSingleQuotedPowerShell('"unelevated"')} ${escapeSingleQuotedPowerShell(prompt)}`,
    'exit $LASTEXITCODE',
  ].join('\n');
}

async function runScript(
  script: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  outputFile: string,
  sessionMode: CodexSessionMode,
): Promise<RunCodexExecFallbackResult> {
  const result = await runPowerShell(script, {
    cwd,
    timeoutMs,
    env,
  });

  let output = '';

  try {
    output = trimOutput(readFileSync(outputFile, 'utf8'));
  } catch {
    output = trimOutput(result.stdout);
  }

  return {
    ...result,
    output,
    sessionMode,
  };
}

export async function runCodexExecFallback(
  options: RunCodexExecFallbackOptions,
): Promise<RunCodexExecFallbackResult> {
  ensureProjectDirectories(options.projectName);

  const codexCmd = resolveCodexExecutable();
  const homeDir = getProjectHome(options.projectName);
  const outputFile = join(homeDir, 'last-message.txt');

  return runScript(
    buildColdStartScript(codexCmd, options.cwd, outputFile, options.prompt),
    options.cwd,
    options.timeoutMs,
    process.env,
    outputFile,
    'cold_start',
  );
}
