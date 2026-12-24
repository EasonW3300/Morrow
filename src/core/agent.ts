import type { ModelErrorKind, ModelPort, ToolCall, ToolResult } from './model.js';
import { SessionContext } from './context.js';
import { hasVisibleText } from '../text.js';
import { unstarted, type CommandPreview, type ToolPort } from '../tools/registry.js';

export type TaskEvent =
  | { type: 'text'; delta: string }
  | { type: 'model'; request: number }
  | { type: 'tool'; call: ToolCall; result: ToolResult };

export type TaskOutcome = 'answered' | 'cancelled' | 'denied' | 'model_error' | 'model_length'
  | 'model_deferred' | 'model_timeout' | 'model_empty' | 'context_limit' | 'rate_limit' | 'quota_exceeded'
  | 'connection' | 'model_unavailable' | 'budget' | 'timeout' | 'cleanup_failed';

export type Confirmation = 'approved' | 'denied' | 'unavailable';

export interface TaskInteraction {
  signal: AbortSignal;
  confirm(preview: CommandPreview, signal: AbortSignal): Promise<Confirmation>;
  onEvent(event: TaskEvent): void;
}

export const MAX_REQUESTS = 10;
const CANCELLED = Symbol('cancelled');

const modelErrors: Record<ModelErrorKind, TaskOutcome> = {
  context_limit: 'context_limit',
  rate_limit: 'rate_limit',
  quota_exceeded: 'quota_exceeded',
  connection: 'connection',
  model_unavailable: 'model_unavailable',
  unknown: 'model_error',
};

function untilCancelled<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T | typeof CANCELLED> {
  if (signal.aborted) return Promise.resolve(CANCELLED);
  return new Promise((resolve, reject) => {
    const abort = () => resolve(CANCELLED);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then<T | typeof CANCELLED>(() => signal.aborted ? CANCELLED : start()).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export class AgentSession<Replay> {
  #context = new SessionContext<Replay>();
  #busy = false;

  constructor(private readonly model: ModelPort<Replay>, private readonly tools: ToolPort) {}

  clear(): boolean {
    if (this.#busy) return false;
    this.#context.clear();
    return true;
  }

  async run(input: string, interaction: TaskInteraction): Promise<TaskOutcome> {
    if (this.#busy) throw new Error('当前会话已有任务在运行。');
    this.#busy = true;
    const checkpoint = this.#context.checkpoint();
    let keepHistory = false;
    try {
      const outcome = await this.runTask(input, interaction, () => { keepHistory = true; });
      if (outcome === 'answered') keepHistory = true;
      return outcome;
    } finally {
      if (!keepHistory) this.#context.rollback(checkpoint);
      this.#busy = false;
    }
  }

  private async runTask(
    input: string,
    { signal, confirm, onEvent }: TaskInteraction,
    recordToolRequest: () => void,
  ): Promise<TaskOutcome> {
    if (signal.aborted) return 'cancelled';
    this.#context.addUser(input);

    for (let request = 1; request <= MAX_REQUESTS; request++) {
      if (signal.aborted) return 'cancelled';
      onEvent({ type: 'model', request });
      let acceptingDeltas = true;
      let showedText = false;
      let pendingSurrogate = '';
      const emitDelta = (delta: string) => {
        if (!delta || signal.aborted) return;
        showedText ||= hasVisibleText(delta);
        onEvent({ type: 'text', delta });
      };
      const reply = await untilCancelled(signal, () => this.model.request({
        messages: this.#context.snapshot(),
        tools: this.tools.declarations(),
        signal,
        onText(delta) {
          if (!acceptingDeltas || signal.aborted || !delta) return;
          const text = pendingSurrogate + delta;
          // Keep split code points intact before the terminal encodes each write.
          pendingSurrogate = /[\ud800-\udbff]$/u.test(text) ? text.slice(-1) : '';
          emitDelta(pendingSurrogate ? text.slice(0, -1) : text);
        },
      })).catch(() => ({ reason: 'error', kind: 'unknown' } as const)).finally(() => { acceptingDeltas = false; });

      if (reply === CANCELLED || signal.aborted || reply.reason === 'aborted') return 'cancelled';
      emitDelta(pendingSurrogate);
      if (signal.aborted) return 'cancelled';
      if (reply.reason === 'length') return 'model_length';
      if (reply.reason === 'deferred') return 'model_deferred';
      if (reply.reason === 'timeout') return 'model_timeout';
      if (reply.reason === 'error') return modelErrors[reply.kind];
      if (reply.reason !== 'stop' && reply.reason !== 'toolUse') return 'model_error';

      const { message } = reply;
      const { calls } = message;
      if ((reply.reason === 'toolUse') !== (calls.length > 0)
        || new Set(calls.map((call) => call.id)).size !== calls.length
        || calls.some((call) => !call.id || !call.name)) return 'model_error';

      const hasFinalText = hasVisibleText(message.text);
      const emitFinalText = () => {
        if (!showedText && hasFinalText) onEvent({ type: 'text', delta: message.text });
      };
      if (calls.length === 0) {
        if (!hasFinalText) return 'model_empty';
        emitFinalText();
        if (signal.aborted) return 'cancelled';
        this.#context.addAssistant(message);
        return 'answered';
      }

      this.#context.addAssistant(message);
      recordToolRequest();
      let outcome: TaskOutcome | undefined = request === MAX_REQUESTS ? 'budget' : undefined;
      let next = 0;
      try {
        emitFinalText();
        while (next < calls.length) {
          const call = calls[next];
          if (!outcome && signal.aborted) outcome = 'cancelled';
          let result: ToolResult;
          if (outcome) {
            result = unstarted('not_run', outcome === 'budget' ? '已达到模型请求上限。' : '当前任务已停止。');
          } else {
            result = await this.handleCall(call, signal, confirm);
            switch (result.status) {
              case 'denied': outcome = 'denied'; break;
              case 'cancelled': outcome = 'cancelled'; break;
              case 'timeout': outcome = 'timeout'; break;
              case 'cleanup_failed': outcome = 'cleanup_failed'; break;
            }
          }
          this.#context.addToolResult(call, result);
          next++;
          onEvent({ type: 'tool', call, result });
        }
      } finally {
        // A failed interaction callback must not leave the recorded tool group unpaired.
        for (const call of calls.slice(next)) {
          this.#context.addToolResult(call, unstarted('not_run', '当前任务已停止。'));
        }
      }
      if (outcome) return outcome;
    }
    return 'budget';
  }

  private async handleCall(call: ToolCall, signal: AbortSignal, confirm: TaskInteraction['confirm']): Promise<ToolResult> {
    const cancelled = () => unstarted('cancelled', '启动前已取消。');
    try {
      const preparation = await untilCancelled(signal, () => this.tools.prepare(call, signal));
      if (preparation === CANCELLED || signal.aborted) return cancelled();
      if (!preparation.ready) return preparation.result;

      const decision = await untilCancelled(signal, () => confirm(preparation.preview, signal));
      if (decision === CANCELLED || signal.aborted) return cancelled();
      if (decision !== 'approved') {
        return unstarted('denied', decision === 'unavailable' ? '此输入不支持交互确认。' : '用户拒绝执行。');
      }
      // Do not race a running tool against cancellation: its result reports cleanup.
      return await preparation.run(signal);
    } catch {
      // A broken tool boundary must still yield a paired result and stop dispatch.
      return unstarted('cleanup_failed', '无法确认工具处理状态；已停止本轮。');
    }
  }
}
