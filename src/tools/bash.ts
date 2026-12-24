import { spawn } from 'node:child_process';
import { Type } from 'typebox';
import type { ToolResult } from '../core/model.js';
import { COMMAND_TIMEOUT_MS, OUTPUT_LIMIT_BYTES, type Workspace } from '../core/safety.js';
import { unstarted, type CommandPreview, type ToolRegistry } from './registry.js';

const parameters = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('read')]),
  path: Type.String({ minLength: 1, maxLength: 1024, description: '工作区内的相对路径，列出当前目录用 .。' }),
}, { additionalProperties: false });

const KILL_GRACE_MS = 500;
const CLOSE_GRACE_MS = 1000;

function runCommand(preview: CommandPreview, signal: AbortSignal): Promise<ToolResult> {
  if (signal.aborted) return Promise.resolve(unstarted('cancelled', '启动前已取消。'));
  return new Promise((resolve) => {
    const child = spawn(preview.executable, preview.args, {
      cwd: preview.cwd,
      env: { LC_ALL: 'C' },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let received = 0;
    let outputTruncated = false;
    let launchFailed = false;
    let settled = false;
    let stopped: 'cancelled' | 'timeout' | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    let closeLimit: ReturnType<typeof setTimeout> | undefined;

    function capture(chunks: Buffer[], chunk: Buffer): void {
      const available = OUTPUT_LIMIT_BYTES - received;
      if (chunk.length > available) outputTruncated = true;
      if (available > 0) {
        const part = chunk.subarray(0, available);
        chunks.push(part);
        received += part.length;
      }
    }

    function finish(result: ToolResult): void {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
      clearTimeout(forceKill);
      clearTimeout(closeLimit);
      resolve(result);
    }

    function stop(status: 'cancelled' | 'timeout'): void {
      if (stopped || settled) return;
      stopped = status;
      child.kill('SIGTERM');
      forceKill = setTimeout(() => {
        child.kill('SIGKILL');
        closeLimit = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish({ status: 'cleanup_failed', started: child.pid !== undefined, detail: '无法确认子进程已经关闭。' });
        }, CLOSE_GRACE_MS);
      }, KILL_GRACE_MS);
    }

    const abort = () => stop('cancelled');
    const timeout = setTimeout(() => stop('timeout'), COMMAND_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => capture(stdout, chunk));
    child.stderr.on('data', (chunk: Buffer) => capture(stderr, chunk));
    child.on('error', () => { launchFailed = true; });
    child.once('close', (exitCode, exitSignal) => {
      const started = child.pid !== undefined;
      if (stopped) {
        finish({ status: stopped, started, exitCode, signal: exitSignal,
          detail: stopped === 'timeout' ? '命令运行超时，子进程已关闭。' : '命令已取消，子进程已关闭。' });
        return;
      }
      if (!started || launchFailed) {
        finish({ status: 'failed', started, detail: '无法运行只读命令。' });
        return;
      }
      try {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const raw = Buffer.concat(stdout);
        if (raw.includes(0)) throw new Error();
        // Flush only if the byte cap did not cut a UTF-8 character in half.
        const text = decoder.decode(raw, { stream: outputTruncated });
        finish({
          status: exitCode === 0 && exitSignal === null ? 'ok' : 'failed',
          started, exitCode, signal: exitSignal, stdout: text, stderr: Buffer.concat(stderr).toString('utf8'),
          outputTruncated,
        });
      } catch {
        finish({ status: 'failed', started, exitCode, signal: exitSignal, detail: '命令输出不是有效的 UTF-8 文本。' });
      }
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function registerBash(registry: ToolRegistry, workspace: Workspace): void {
  let disabled = false;
  registry.register({
    name: 'bash',
    description: '只读工作区工具：list 列出一层目录，read 读取一个小型 UTF-8 文本文件。不接受 Shell 命令、选项或绝对路径。',
    parameters,
    async prepare({ action, path }, signal) {
      if (disabled) return { ready: false, result: unstarted('blocked', '此会话已暂停命令执行。') };
      if (signal.aborted) return { ready: false, result: unstarted('cancelled', '启动前已取消。') };
      const target = await workspace.check(action, path);
      if (target.status !== 'ready') return { ready: false, result: unstarted(target.status, target.detail) };

      const preview = {
        executable: action === 'list' ? '/bin/ls' : '/bin/cat',
        args: action === 'list' ? ['-1', target.absolute] : [target.absolute],
        cwd: workspace.root,
      };
      return { ready: true, preview, async run(signal) {
        const rechecked = await workspace.check(action, path);
        if (signal.aborted) return unstarted('cancelled', '启动前已取消。');
        if (rechecked.status !== 'ready') return unstarted(rechecked.status, rechecked.detail);
        const result = await runCommand(preview, signal);
        if (result.status === 'cleanup_failed') disabled = true;
        return result;
      } };
    },
  });
}
