import type { TSchema } from 'typebox';

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: TSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export type ToolStatus = 'ok' | 'failed' | 'not_found' | 'blocked' | 'denied' | 'cancelled' | 'not_run' | 'timeout' | 'cleanup_failed';

export interface ToolResult {
  status: ToolStatus;
  started: boolean;
  detail?: string;
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
}

export interface AssistantMessage<Replay> {
  role: 'assistant';
  text: string;
  calls: readonly ToolCall[];
  replay: Replay;
}

export type Message<Replay> =
  | { role: 'user'; text: string; timestamp: number }
  | AssistantMessage<Replay>
  | { role: 'tool'; call: ToolCall; result: ToolResult; timestamp: number };

export type ModelErrorKind = 'context_limit' | 'rate_limit' | 'quota_exceeded' | 'connection' | 'model_unavailable' | 'unknown';

export type ModelReply<Replay> =
  | { reason: 'stop' | 'toolUse'; message: AssistantMessage<Replay> }
  | { reason: 'aborted' | 'length' | 'deferred' | 'timeout' }
  | { reason: 'error'; kind: ModelErrorKind };

export interface ModelPort<Replay> {
  request(options: {
    messages: readonly Message<Replay>[];
    tools: readonly ToolDeclaration[];
    signal: AbortSignal;
    onText: (delta: string) => void;
  }): Promise<ModelReply<Replay>>;
}
