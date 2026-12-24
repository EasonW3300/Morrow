const protocols = ['openai-responses', 'openai-completions', 'anthropic-messages'] as const;
export type Protocol = typeof protocols[number];

const providers = ['openai', 'anthropic', 'openai-compatible', 'magpie'] as const;
type Provider = typeof providers[number];

export interface Config {
  provider: Provider;
  protocol: Protocol;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  workspace: string;
}

export class ConfigError extends Error {}

const official = {
  openai: { protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
} as const;

function choice<T extends string>(field: string, value: string | undefined, values: readonly T[]): T {
  const match = values.find((candidate) => candidate === value);
  if (!match) throw new ConfigError(`${field} 必须是 ${values.join('、')} 之一。`);
  return match;
}

function endpoint(value: string | undefined): string {
  const loopback = ['localhost', '127.0.0.1', '[::1]'];
  const url = value && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.includes(url.hostname)))
    || url.username || url.password || url.search || url.hash) {
    throw new ConfigError('MORROW_BASE_URL 必须是无凭据、查询参数或片段的 HTTPS 服务地址（回环地址可用 HTTP）。');
  }
  return url.href.replace(/\/+$/, '');
}

export function loadConfig(env: NodeJS.ProcessEnv, cwd: string): Config {
  const provider = choice('MORROW_PROVIDER', env.MORROW_PROVIDER, providers);
  const direct = provider === 'openai' || provider === 'anthropic' ? official[provider] : undefined;
  const requiredProtocol = direct?.protocol ?? (provider === 'openai-compatible' ? 'openai-completions' : undefined);
  const protocol = choice('MORROW_PROTOCOL', env.MORROW_PROTOCOL ?? requiredProtocol, protocols);
  if (requiredProtocol && requiredProtocol !== protocol) {
    throw new ConfigError(`MORROW_PROTOCOL 必须与所选供应商匹配（${requiredProtocol}）。`);
  }

  const baseUrl = endpoint(env.MORROW_BASE_URL ?? direct?.baseUrl);
  if (direct && baseUrl !== direct.baseUrl) {
    throw new ConfigError('MORROW_BASE_URL 与官方地址不匹配。使用代理时请选择对应的供应商。');
  }
  const modelId = env.MORROW_MODEL;
  if (!modelId || !/^[\w.\-/+:]{1,256}$/.test(modelId)) {
    throw new ConfigError('MORROW_MODEL 必须是有效的模型 ID。');
  }
  const keyName = env.MORROW_API_KEY_ENV;
  if (!keyName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName)) {
    throw new ConfigError('MORROW_API_KEY_ENV 必须是保存凭据的环境变量名，不是密钥本身。');
  }
  const apiKey = env[keyName];
  if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new ConfigError('MORROW_API_KEY_ENV 指向的环境变量没有有效的凭据。');
  }
  return { provider, protocol, baseUrl, modelId, apiKey, workspace: env.MORROW_WORKSPACE ?? cwd };
}
