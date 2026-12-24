import { runCli } from './cli/index.js';
import { ConfigError, loadConfig } from './config.js';
import { AgentSession } from './core/agent.js';
import { Workspace, WorkspaceError } from './core/safety.js';
import { createPiModel } from './llm/pi.js';
import { registerBash } from './tools/bash.js';
import { ToolRegistry } from './tools/registry.js';

const usage = `Morrow v0.1.2
使用方式：pnpm dev（或 node dist/index.js）
模型配置：MORROW_PROVIDER、MORROW_PROTOCOL、MORROW_BASE_URL、MORROW_MODEL、MORROW_API_KEY_ENV。
可选：MORROW_WORKSPACE 指定受信的非敏感工作区，默认为当前目录。
交互终端：/clear 清空当前会话的对话与工具历史，不更改模型配置与工作区。
/exit 退出；Ctrl+C 取消当前任务。`;

if (process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2])) {
  process.stdout.write(`${usage}\n`);
} else {
  try {
    const config = loadConfig(process.env, process.cwd());
    const workspace = await Workspace.open(config.workspace);
    const registry = new ToolRegistry();
    registerBash(registry, workspace);
    const session = new AgentSession(createPiModel(config), registry);
    await runCli(session, { provider: config.provider, workspace: workspace.root });
  } catch (error) {
    const detail = error instanceof ConfigError || error instanceof WorkspaceError ? error.message : '无法启动 Morrow。';
    process.stderr.write(`${detail}\n${usage}\n`);
    process.exitCode = 1;
  }
}
