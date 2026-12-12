import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HUB_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

export function resolveRuntimeDir(name: 'data' | 'worktrees'): string {
  const configured = name === 'data' ? process.env.AGENT_HUB_DATA_DIR : process.env.AGENT_HUB_WORKTREES_DIR;
  return path.resolve(HUB_ROOT, configured || name);
}

/** 对外显示受管目录时使用相对路径，实际读写仍使用原始路径。 */
export function displayManagedPath(filename: string): string {
  if (!path.isAbsolute(filename)) return filename;
  const roots = (['data', 'worktrees'] as const).map(name => ({ name, root: resolveRuntimeDir(name) }));
  for (const { name, root } of roots.sort((a, b) => b.root.length - a.root.length)) {
    const relative = path.relative(root, filename);
    if (relative === '') return name;
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      return name + '/' + relative.split(path.sep).join('/');
    }
  }
  return filename;
}
