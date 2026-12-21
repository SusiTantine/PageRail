import { homedir } from 'node:os';
import { join } from 'node:path';

/** Root of PageRail's local state. Override with PAGERAIL_HOME (used by tests). */
function pagerailHome(): string {
  return process.env.PAGERAIL_HOME ?? join(homedir(), '.pagerail');
}

export const paths = {
  profilesDir: () => join(pagerailHome(), 'profiles'),
  profileConfig: (name: string) => join(pagerailHome(), 'profiles', `${name}.yaml`),
  /** Encrypted login state (auth-state.ts). */
  profileState: (name: string) => join(pagerailHome(), 'profiles', `${name}.state.enc`),
  /** Plaintext login state written by older versions; encrypted and removed on first use. */
  profileStateLegacy: (name: string) => join(pagerailHome(), 'profiles', `${name}.state.json`),
  stateDb: () => join(pagerailHome(), 'state.db'),
  /** Key of the parameter hashes when there is no credential store (local-key.ts). */
  localKey: () => join(pagerailHome(), 'local.key'),
  auditDir: () => join(pagerailHome(), 'audit'),
  tracesDir: () => join(pagerailHome(), 'traces'),
  /** Authoritative copies of recordings (the workspace copy given to the authoring agent may be edited). */
  draftRecord: (name: string) => join(pagerailHome(), 'drafts', name),
  /** The only directory `upload` steps may take files from. */
  uploadDir: () => process.env.PAGERAIL_UPLOAD_DIR ?? join(pagerailHome(), 'uploads'),
  /** Previous versions of rails replaced or removed with `pagerail rail put` / `rm`. */
  railHistoryDir: () => join(pagerailHome(), 'rail-history'),
};
