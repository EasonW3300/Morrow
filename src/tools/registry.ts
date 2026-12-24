import type { Static, TSchema } from 'typebox';
import { Check } from 'typebox/value';
import type { ToolCall, ToolDeclaration, ToolResult, ToolStatus } from '../core/model.js';

export interface CommandPreview {
  executable: string;
  args: readonly string[];
  cwd: string;
}

export type ToolPreparation =
  | { ready: false; result: ToolResult }
  | { ready: true; preview: CommandPreview; run(signal: AbortSignal): Promise<ToolResult> };

interface ToolDefinition<Schema extends TSchema> extends ToolDeclaration {
  parameters: Schema;
  prepare(args: Static<Schema>, signal: AbortSignal): Promise<ToolPreparation>;
}

export interface ToolPort {
  declarations(): readonly ToolDeclaration[];
  prepare(call: ToolCall, signal: AbortSignal): Promise<ToolPreparation>;
}

export function unstarted(status: ToolStatus, detail: string): ToolResult {
  return { status, started: false, detail };
}

export class ToolRegistry implements ToolPort {
  #entries = new Map<string, { declaration: ToolDeclaration; prepare: ToolPort['prepare'] }>();

  register<Schema extends TSchema>(definition: ToolDefinition<Schema>): void {
    const { name, description, parameters } = definition;
    if (this.#entries.has(name)) throw new Error('工具名称重复。');
    this.#entries.set(name, {
      declaration: { name, description, parameters },
      async prepare(call, signal) {
        if (!Check(parameters, call.arguments)) {
          return { ready: false, result: unstarted('blocked', '工具参数不符合声明。') };
        }
        return definition.prepare(call.arguments, signal);
      },
    });
  }

  declarations(): readonly ToolDeclaration[] {
    return [...this.#entries.values()].map(({ declaration }) => declaration);
  }

  async prepare(call: ToolCall, signal: AbortSignal): Promise<ToolPreparation> {
    const entry = this.#entries.get(call.name);
    if (!entry) return { ready: false, result: unstarted('blocked', '未知工具。') };
    return entry.prepare(call, signal);
  }
}
