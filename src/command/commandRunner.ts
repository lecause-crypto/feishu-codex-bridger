import { spawn } from 'node:child_process';

export interface RunPowerShellResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
}

export interface RunPowerShellOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const POWERSHELL_EXE = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

export function runPowerShell(script: string, options: RunPowerShellOptions): Promise<RunPowerShellResult> {
  return new Promise((resolve) => {
    const child = spawn(
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        cwd: options.cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: options.env,
      },
    );

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let finished = false;
    let timeoutHandle: NodeJS.Timeout | undefined;

    const done = (result: RunPowerShellResult) => {
      if (finished) {
        return;
      }

      finished = true;

      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }

      resolve(result);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      done({
        stdout,
        stderr: stderr ? `${stderr}\n${error.message}` : error.message,
        exitCode: null,
        timedOut,
        spawnError: error.message,
      });
    });

    child.on('close', (code) => {
      done({
        stdout,
        stderr,
        exitCode: code,
        timedOut,
      });
    });

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, options.timeoutMs);
    }
  });
}
