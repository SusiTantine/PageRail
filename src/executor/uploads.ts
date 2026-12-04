/**
 * Files an `upload` step may send (rail-spec.md 3.3). Only regular files directly inside the upload
 * directory (PAGERAIL_UPLOAD_DIR, default ~/.pagerail/uploads): no paths, no symbolic links, size-limited
 * (PAGERAIL_UPLOAD_MAX_MB, default 2048 = 2 GB). Checked by the Gateway before a call is queued, and again by
 * the Executor right before uploading.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from '../paths.js';
import { render } from '../spec/template.js';
import { type Step, actionOf } from '../spec/types.js';

/** Default size limit of one uploaded file, in MB (2 GB). */
export const DEFAULT_UPLOAD_MAX_MB = 2048;
const MB = 1024 * 1024;

/**
 * Size limit of one uploaded file in bytes: PAGERAIL_UPLOAD_MAX_MB (a positive whole number of MB), or the
 * default. A value that is set but not valid refuses every upload rather than silently using the default.
 */
export function uploadLimit(): { bytes: number } | { problem: string } {
  const raw = process.env.PAGERAIL_UPLOAD_MAX_MB;
  if (raw === undefined || raw.trim() === '') return { bytes: DEFAULT_UPLOAD_MAX_MB * MB };
  const mb = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(mb) || mb < 1 || mb * MB > Number.MAX_SAFE_INTEGER) {
    return { problem: `环境变量 PAGERAIL_UPLOAD_MAX_MB 应为正整数（单位 MB），当前为 "${raw}"` };
  }
  return { bytes: mb * MB };
}

/** "2 GB" / "500 MB" */
export function formatLimit(bytes: number): string {
  const mb = bytes / MB;
  return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
}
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
  const limit = uploadLimit();
  if ('problem' in limit) return limit;
  if (st.size > limit.bytes) return { problem: `文件超过 ${formatLimit(limit.bytes)}（上限可用环境变量 PAGERAIL_UPLOAD_MAX_MB 调整）` };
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
