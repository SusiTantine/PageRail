/**
 * Files an `upload` step may send (rail-spec.md 3.3). Only regular files directly inside the upload
 * directory (PAGERAIL_UPLOAD_DIR, default ~/.pagerail/uploads): no paths, no symbolic links, size-limited.
 * Checked by the Gateway before a call is queued, and again by the Executor right before uploading.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from '../paths.js';
import { render } from '../spec/template.js';
import { type Step, actionOf } from '../spec/types.js';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Path separators (both kinds), drive / stream colons, control characters. */
const BAD_NAME = /[\\/:]|[\u0000-\u001f]/u;

export type UploadCheck = { path: string } | { problem: string };

export function resolveUploadFile(name: string, dir = paths.uploadDir()): UploadCheck {
  if (!name || name === '.' || name === '..' || BAD_NAME.test(name)) return { problem: '文件名不能包含路径或特殊字符' };
  let base: string;
  try {
    base = realpathSync(dir);
  } catch {
    return { problem: '上传目录不存在' };
  }
  const full = join(base, name);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return { problem: '上传目录中没有这个文件' };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { problem: '只能上传上传目录中的普通文件（不能是符号链接或目录）' };
  if (dirname(realpathSync(full)) !== base) return { problem: '文件不在上传目录中' };
  if (st.size > MAX_UPLOAD_BYTES) return { problem: `文件超过 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB` };
  return { path: full };
}

/** Every file the rail's upload steps would send with these parameters, or the first problem. */
export function checkUploads(steps: readonly Step[], params: Record<string, unknown>, dir?: string): { problem: string; step: number } | null {
  for (const [i, step] of steps.entries()) {
    if (actionOf(step) !== 'upload') continue;
    for (const t of (step as { files: string[] }).files) {
      const r = resolveUploadFile(render(t, params, 'literal'), dir);
      if ('problem' in r) return { problem: r.problem, step: i + 1 };
    }
  }
  return null;
}
