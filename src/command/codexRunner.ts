import { runCodexSession, type CodexSessionMode } from './codexSessionManager';

export interface CodexProgressUpdate {
  source: 'reasoning_summary' | 'agent_message' | 'status';
  text: string;
}

export interface RunCodexOptions {
  projectName: string;
  cwd: string;
  prompt: string;
  timeoutMs?: number;
  model: string;
  effort: string;
  executionMode: 'safe' | 'unsafe';
  threadStartMode: 'new' | 'resume-last';
  onProgress?: (update: CodexProgressUpdate) => void;
}

export interface RunCodexResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
  output?: string;
  sessionMode: CodexSessionMode;
  transport?: 'app_server';
}

function isInterruptedError(message: string): boolean {
  return message === 'Codex turn was interrupted';
}

export async function runCodexCli(options: RunCodexOptions): Promise<RunCodexResult> {
  try {
    const result = await runCodexSession({
      projectName: options.projectName,
      workdir: options.cwd,
      prompt: options.prompt,
      timeoutMs: options.timeoutMs ?? 300_000,
      model: options.model,
      effort: options.effort,
      executionMode: options.executionMode,
      threadStartMode: options.threadStartMode,
      onProgress: options.onProgress,
    });

    return {
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      output: result.output,
      sessionMode: result.sessionMode,
      transport: 'app_server',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    const timedOut = message === 'Codex call timed out';
    const interrupted = isInterruptedError(message);

    return {
      stdout: '',
      stderr: message,
      exitCode: timedOut || interrupted ? null : 1,
      timedOut,
      spawnError: timedOut ? undefined : interrupted ? 'Codex call cancelled' : message,
      output: '',
      sessionMode: 'cold_start',
      transport: 'app_server',
    };
  }
}
