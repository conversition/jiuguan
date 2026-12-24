import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/** Opt-in fixed local file. Never log its contents; it contains spending bounds. */
export function readTurnOperationConfigText(env: Readonly<Record<string, string | undefined>>): string | null {
  const mode = env.JG_TURN_OPERATION_CONFIG;
  const legacy = env.JG_TURN_OPERATION_CONFIG_JSON;
  if (mode === undefined || mode === '') return legacy?.trim() ? legacy : null;
  if ((mode !== '1' && mode !== 'auto') || legacy?.trim()) throw new Error('turn-operation-config-source-invalid');
  const directory = env.JG_USER_DATA_DIR;
  if (!directory || !isAbsolute(directory)) throw new Error('turn-operation-config-directory-invalid');
  const path = join(directory, 'turn-operation-config.json');
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (mode === 'auto' && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('turn-operation-config-file-unavailable');
  }
  try {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size < 2 || stats.size > 65_536)
      throw new Error('invalid');
    const content = readFileSync(path, 'utf8');
    if (!content.trim() || Buffer.byteLength(content, 'utf8') > 65_536) throw new Error('invalid');
    return content;
  } catch { throw new Error('turn-operation-config-file-unavailable'); }
}
