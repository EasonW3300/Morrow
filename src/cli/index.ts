import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';
import { MAX_REQUESTS, type TaskEvent, type TaskInteraction, type TaskOutcome, type Confirmation } from '../core/agent.js';
import type { ToolStatus } from '../core/model.js';
import { safeText } from '../text.js';

type Session = {
  run(message: string, interaction: TaskInteraction): Promise<TaskOutcome>;
  clear(): boolean;
};

const busyNotice = '任务执行中，本条输入未发送。可按 Ctrl+C 取消';

const outcomes: Record<Exclude<TaskOutcome, 'answered'>, string> = {
  cancelled: '当前任务已取消。',
  denied: '未获确认，当前任务已停止。',
  model_error: '模型请求失败。请检查服务；可输入 /clear 清空会话后重新提问。',
  context_limit: '模型请求失败：上下文超限。输入 /clear 清空会话后重新提问',
  rate_limit: '模型请求失败：请求受限。请稍后重试。',
  quota_exceeded: '模型请求失败：额度不足。请检查当前模型服务的账户额度或用量限制。',
  connection: '模型请求失败：连接失败。请检查网络与服务地址。',
  model_unavailable: '模型请求失败：模型不可用。请核对模型配置。',
  model_empty: '模型未返回有效回答',
  model_length: '模型回复被截断，当前任务已停止。',
  model_deferred: '模型没有即时完成回复，当前任务已停止。',
  model_timeout: '模型响应超时，当前任务已停止。',
  budget: `已达到 ${MAX_REQUESTS} 次模型请求上限，当前任务已停止。`,
  timeout: '命令超时，当前任务已停止。',
  cleanup_failed: '无法确认工具处理状态，当前任务已停止。',
};

const toolLabels: Record<ToolStatus, string> = {
  ok: '已完成', failed: '失败', not_found: '未找到', blocked: '已拦截', denied: '未获确认',
  cancelled: '已取消', not_run: '未执行', timeout: '超时', cleanup_failed: '无法确认清理完成',
};

function safeArgument(value: string): string {
  return `'${safeText(value).replaceAll("'", "'\\''")}'`;
}

export async function runCli(session: Session, settings: { provider: string; workspace: string }): Promise<void> {
  const terminal = stdin.isTTY === true && stdout.isTTY === true;
  const input = createInterface({ input: stdin, output: stdout, terminal, crlfDelay: Infinity });
  let task: AbortController | undefined;
  let pending: ((decision: Confirmation) => void) | undefined;
  let textLineOpen = false;
  let closed = false;

  function endText(): void {
    if (textLineOpen) stdout.write('\n');
    textLineOpen = false;
  }

  function event(event: TaskEvent): void {
    if (event.type === 'text') {
      const text = safeText(event.delta);
      if (text) {
        stdout.write(text);
        textLineOpen = !text.endsWith('\n');
      }
    } else if (event.type === 'tool') {
      endText();
      const { result } = event;
      const status = !result.started ? '，未启动进程'
        : typeof result.exitCode === 'number' ? `，退出码 ${result.exitCode}` : '';
      stdout.write(`[工具] ${toolLabels[result.status]}${status}${result.detail ? `：${safeText(result.detail)}` : ''}\n`);
      for (const [label, raw] of [['输出', result.stdout], ['错误输出', result.stderr]]) {
        if (!raw) continue;
        const text = safeText(raw);
        stdout.write(`${label}：\n${text.slice(0, 4000)}${text.length > 4000 ? '\n（界面省略其余内容）' : ''}\n`);
      }
      if (result.outputTruncated) stdout.write('（工具输出超过上限，回传内容不完整。）\n');
    }
  }

  function clearLine(): void {
    // readline can redraw on input.write; never redraw the previous prompt.
    input.setPrompt('');
    if (!input.line) return;
    input.write(null, { ctrl: true, name: 'u' });
    input.write(null, { ctrl: true, name: 'k' });
  }

  const confirm: TaskInteraction['confirm'] = (preview, signal) => {
    endText();
    if (terminal && !closed) clearLine();
    stdout.write(`[命令] ${[preview.executable, ...preview.args].map(safeArgument).join(' ')}\n`);
    stdout.write(`[目录] ${safeArgument(preview.cwd)}\n`);
    if (!terminal || signal.aborted || closed) return Promise.resolve('unavailable');
    stdout.write(`[确认] 输出将发给 ${settings.provider} 所配置的模型。\n`);
    return new Promise((resolve) => {
      const finish = (decision: Confirmation) => {
        if (pending !== finish) return;
        signal.removeEventListener('abort', abort);
        pending = undefined;
        input.setPrompt('');
        resolve(decision);
      };
      const abort = () => finish('denied');
      pending = finish;
      signal.addEventListener('abort', abort, { once: true });
      input.setPrompt('执行此命令？[y/N] ');
      input.prompt();
    });
  };

  const prompt = () => {
    if (closed) return;
    input.setPrompt('> ');
    input.prompt();
  };

  const interrupt = () => {
    if (task) {
      endText();
      if (pending) stdout.write('\n');
      task.abort();
    } else if (terminal && !closed) {
      clearLine();
      stdout.write('\n');
      prompt();
    } else {
      input.close();
    }
  };

  async function run(message: string): Promise<void> {
    task = new AbortController();
    try {
      const outcome = await session.run(message, { signal: task.signal, confirm, onEvent: event });
      endText();
      if (outcome !== 'answered') stdout.write(`[任务] ${outcomes[outcome]}\n`);
    } catch {
      endText();
      stdout.write('[任务] 无法完成本轮。\n');
    } finally {
      task = undefined;
    }
  }

  process.on('SIGINT', interrupt);
  input.on('SIGINT', interrupt);
  try {
    if (!terminal) {
      for await (const line of input) {
        const message = line.trim();
        if (message === '/exit') break;
        if (message) await run(message);
      }
      return;
    }

    stdout.write(`Morrow · ${settings.provider} · 工作区 ${safeArgument(settings.workspace)}\n`);
    stdout.write('/clear 清空会话的对话与工具历史 · /exit 退出 · Ctrl+C 取消当前任务\n');
    await new Promise<void>((resolve) => {
      let running: Promise<void> | undefined;
      input.once('close', () => {
        closed = true;
        task?.abort();
        if (running) void running.then(resolve);
        else resolve();
      });
      input.on('line', (line) => {
        if (closed) return;
        const message = line.trim();
        if (pending) {
          pending(/^y(?:es)?$/i.test(message) ? 'approved' : 'denied');
          return;
        }
        if (running) {
          if (message) {
            endText();
            stdout.write(`${busyNotice}\n`);
          }
          return;
        }
        if (message === '/exit') input.close();
        else if (message === '/clear') {
          stdout.write(`${session.clear() ? '会话已清空' : busyNotice}\n`);
          prompt();
        } else if (!message) prompt();
        else {
          input.setPrompt('');
          running = run(message).then(() => {
            running = undefined;
            if (!closed) {
              clearLine();
              prompt();
            }
          });
        }
      });
      prompt();
    });
  } finally {
    input.off('SIGINT', interrupt);
    process.off('SIGINT', interrupt);
    input.close();
  }
}
