import type { AssistantMessage, Message, ToolCall, ToolResult } from './model.js';

export class SessionContext<Replay> {
  #messages: Message<Replay>[] = [];

  snapshot(): readonly Message<Replay>[] {
    return this.#messages.slice();
  }

  checkpoint(): number {
    return this.#messages.length;
  }

  rollback(checkpoint: number): void {
    this.#messages.splice(checkpoint);
  }

  clear(): void {
    this.#messages.length = 0;
  }

  addUser(text: string): void {
    this.#messages.push({ role: 'user', text, timestamp: Date.now() });
  }

  addAssistant(message: AssistantMessage<Replay>): void {
    this.#messages.push(message);
  }

  addToolResult(call: ToolCall, result: ToolResult): void {
    this.#messages.push({ role: 'tool', call, result, timestamp: Date.now() });
  }
}
