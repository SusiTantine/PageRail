/** Wires compiled rails, the store, the executor and the gateway for one process. */
import { createHash, randomBytes } from 'node:crypto';
import { type FSWatcher, mkdirSync, readFileSync, watch } from 'node:fs';
import { hostname } from 'node:os';
import { authOf } from './local/auth-state.js';
import { Executor } from './executor/executor.js';
import { AuditLog } from './gateway/audit.js';
import { Gateway, type GatewayOptions } from './gateway/gateway.js';
import { paths } from './local/paths.js';
import { type AuthProfile, loadAllProfiles } from './local/profiles.js';
import { proxyFromEnv } from './browser/proxy.js';
import { type CompiledRail, type RailCompileError } from './spec/compile.js';
import { compileRailDir } from './rails/load.js';
import { openDb } from './store/db.js';
import { Store } from './store/store.js';

export interface RuntimeOptions {
  railsDir: string;
  channel?: string;
  /** Run rails without a visible browser window. Default: visible, so the user can watch the run. */
  headless?: boolean;
  trace?: boolean;
  gateway?: Partial<GatewayOptions>;
}

export interface ReloadResult {
  /** False when a rail failed to compile: the previous set stays in use, unchanged. */
  ok: boolean;
  rails: CompiledRail[];
  failures: RailCompileError[];
  /** Rails added, changed or removed by this reload. */
  added: string[];
  changed: string[];
  removed: string[];
  /** Pending / approved approvals expired because their rail changed or was removed. */
  expiredApprovals: number;
}

export interface Runtime {
  gateway: Gateway;
  /** The rails in use (replaced by a successful reload). */
  rails: CompiledRail[];
  failures: RailCompileError[];
  /** Compile the rails directory again; swap the set in only if every rail compiles. */
  reload(): ReloadResult;
  /** Reload whenever the rails directory changes (debounced). Returns a function that stops watching. */
  watch(onReload: (r: ReloadResult) => void, debounceMs?: number): () => void;
  close(): Promise<void>;
}

export const processOwnerId = () => `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;

export function openStore(owner = processOwnerId()): Store {
  return new Store(openDb(paths.stateDb()), owner);
}

/** Open the store for one command and close it afterwards, also when `fn` throws or its promise rejects. */
export function withStore<T>(fn: (store: Store) => T): T {
  const store = openStore();
  let result: T;
  try {
    result = fn(store);
  } catch (e) {
    store.db.close();
    throw e;
  }
  if (result instanceof Promise) return result.finally(() => store.db.close()) as T;
  store.db.close();
  return result;
}

/**
 * Content hash of each rail's file and its site entry, by rail name: what decides whether a rail changed
 * (a site moving to another address changes where the rail operates).
 */
function railHashes(rails: readonly CompiledRail[]): Map<string, string> {
  return new Map(rails.map((r) => {
    let source = '';
    try {
      source = r.file ? readFileSync(r.file, 'utf8') : '';
    } catch {
      /* removed meanwhile: hash of nothing, a later reload sees it gone */
    }
    return [r.doc.name, createHash('sha256').update(source).update(JSON.stringify(r.site ?? null)).digest('hex')];
  }));
}

export function createRuntime(opts: RuntimeOptions): Runtime {
  // a bad PAGERAIL_PROXY fails here, with its own message, rather than as an INTERNAL error on the first call
  proxyFromEnv();
  let profiles: Map<string, AuthProfile> = loadAllProfiles();
  const first = compileRailDir(opts.railsDir, { profiles });
  let hashes = railHashes(first.rails);
  const store = openStore();
  const executor = new Executor({
    headless: opts.headless ?? false,
    ...(opts.trace !== undefined ? { trace: opts.trace } : {}),
    ...(opts.channel ? { channel: opts.channel } : {}),
  });
  const gateway = new Gateway(
    new Map(first.rails.map((r) => [r.doc.name, r])),
    store,
    executor,
    (name) => {
      const profile = profiles.get(name);
      return profile ? authOf(profile) : undefined;
    },
    new AuditLog(paths.auditDir()),
    // approvals are reviewed in batches with `pagerail review` (approval-window.ts)
    { ...opts.gateway },
  );

  const rt: Runtime = {
    gateway,
    rails: first.rails,
    failures: first.failures,

    reload() {
      const nextProfiles = loadAllProfiles();
      const { rails, failures } = compileRailDir(opts.railsDir, { profiles: nextProfiles });
      const next = railHashes(rails);
      const added = [...next.keys()].filter((n) => !hashes.has(n));
      const changed = [...next.keys()].filter((n) => hashes.has(n) && hashes.get(n) !== next.get(n));
      const removed = [...hashes.keys()].filter((n) => !next.has(n));
      if (failures.length) return { ok: false, rails: rt.rails, failures, added, changed, removed, expiredApprovals: 0 };
      // an approval was given for what the rail did then; once it changes, that no longer holds
      const now = Date.now();
      let expiredApprovals = 0;
      for (const n of [...changed, ...removed]) expiredApprovals += store.expireApprovalsForRail(n, now);
      profiles = nextProfiles;
      hashes = next;
      rt.rails = rails;
      rt.failures = [];
      gateway.setRails(new Map(rails.map((r) => [r.doc.name, r])));
      return { ok: true, rails, failures, added, changed, removed, expiredApprovals };
    },

    watch(onReload, debounceMs = 800) {
      mkdirSync(opts.railsDir, { recursive: true });
      let timer: NodeJS.Timeout | undefined;
      const watcher: FSWatcher = watch(opts.railsDir, () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          try {
            onReload(rt.reload());
          } catch {
            /* the directory may be mid-change; the next event retries */
          }
        }, debounceMs);
        timer.unref();
      });
      watcher.on('error', () => {});
      return () => {
        clearTimeout(timer);
        watcher.close();
      };
    },

    async close() {
      gateway.close();
      await executor.close();
      store.db.close();
    },
  };
  return rt;
}
