/** Wires compiled rails, the store, the executor and the gateway for one process. */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { Executor } from './executor/executor.js';
import { AuditLog } from './gateway/audit.js';
import { Gateway, type GatewayOptions } from './gateway/gateway.js';
import { paths } from './paths.js';
import { loadAllProfiles } from './profiles.js';
import { type CompiledRail, type RailCompileError, compileRailDir } from './spec/compile.js';
import { openDb } from './store/db.js';
import { Store } from './store/store.js';

export interface RuntimeOptions {
  railsDir: string;
  channel?: string;
  headed?: boolean;
  trace?: boolean;
  gateway?: Partial<GatewayOptions>;
}

export interface Runtime {
  gateway: Gateway;
  rails: CompiledRail[];
  failures: RailCompileError[];
  close(): Promise<void>;
}

export const processOwnerId = () => `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;

export function openStore(owner = processOwnerId()): Store {
  return new Store(openDb(paths.stateDb()), owner);
}

export function createRuntime(opts: RuntimeOptions): Runtime {
  const profiles = loadAllProfiles();
  const { rails, failures } = compileRailDir(opts.railsDir, { profiles });
  const store = openStore();
  const executor = new Executor({
    headless: !opts.headed,
    ...(opts.trace !== undefined ? { trace: opts.trace } : {}),
    ...(opts.channel ? { channel: opts.channel } : {}),
  });
  const gateway = new Gateway(
    new Map(rails.map((r) => [r.doc.name, r])),
    store,
    executor,
    (name) => {
      const profile = profiles.get(name);
      return profile ? { profile, statePath: paths.profileState(name) } : undefined;
    },
    new AuditLog(paths.auditDir()),
    opts.gateway,
  );
  return {
    gateway,
    rails,
    failures,
    async close() {
      gateway.close();
      await executor.close();
      store.db.close();
    },
  };
}
