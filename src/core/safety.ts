import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse, resolve, sep } from 'node:path';

export const COMMAND_TIMEOUT_MS = 30_000;
export const OUTPUT_LIMIT_BYTES = 64 * 1024;

export type ReadAction = 'list' | 'read';
type PathCheck = { status: 'ready'; absolute: string } | { status: 'blocked' | 'not_found'; detail: string };

const unsafeName = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\\]/u;

function isSensitive(part: string): boolean {
  const name = part.toLowerCase();
  return ['.git', '.ssh', '.aws', '.gnupg', '.npmrc', '.netrc', '.zcode', '.env', 'secrets', 'credentials'].includes(name)
    || name.startsWith('.env.') || /\.(?:pem|p12|pfx|key)$/.test(name);
}

export class WorkspaceError extends Error {}

export class Workspace {
  private constructor(readonly root: string) {}

  static async open(path: string): Promise<Workspace> {
    try {
      if (!path || unsafeName.test(path)) throw new Error();
      const root = await realpath(path);
      if (root === parse(root).root || unsafeName.test(root) || !(await stat(root)).isDirectory()) throw new Error();
      return new Workspace(root);
    } catch {
      throw new WorkspaceError('工作区必须是可访问的受信目录，不能是文件系统根目录。请检查 MORROW_WORKSPACE。');
    }
  }

  async check(action: ReadAction, path: string): Promise<PathCheck> {
    if (!path || isAbsolute(path) || unsafeName.test(path)) {
      return { status: 'blocked', detail: '只允许工作区内的相对路径。' };
    }
    const parts = path.split(sep).filter((part) => part !== '' && part !== '.');
    if (parts.some((part) => part === '..' || isSensitive(part))) {
      return { status: 'blocked', detail: '路径越界或属于不可读取的范围。' };
    }

    try {
      if (await realpath(this.root) !== this.root || !(await lstat(this.root)).isDirectory()) {
        return { status: 'blocked', detail: '工作区已改变。' };
      }
      let absolute = this.root;
      for (const [index, part] of parts.entries()) {
        absolute = resolve(absolute, part);
        const info = await lstat(absolute);
        const needsDirectory = action === 'list' || index < parts.length - 1;
        if (info.isSymbolicLink() || (needsDirectory ? !info.isDirectory() : !info.isFile())) {
          return { status: 'blocked', detail: '路径包含符号链接，或目标不是所需的目录或普通文件。' };
        }
        if (!needsDirectory && info.size > OUTPUT_LIMIT_BYTES) {
          return { status: 'blocked', detail: '文件超过首版读取上限。' };
        }
      }
      if (action === 'read' && parts.length === 0) {
        return { status: 'blocked', detail: '读取文件需要一个普通文件路径。' };
      }
      return { status: 'ready', absolute };
    } catch (error) {
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
      return missing ? { status: 'not_found', detail: '工作区中的目标不存在。' }
        : { status: 'blocked', detail: '无法确认路径在允许范围内。' };
    }
  }
}
