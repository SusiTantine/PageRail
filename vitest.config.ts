import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Component tests drive real browsers and run in parallel files; under load a recording plus a
    // replay can exceed vitest's 5 s default. The timeout only guards against hangs.
    testTimeout: 30_000,
    hookTimeout: 30_000, // hooks start browsers too
    // a key for tests only: they never read or write the real credential store
    env: { PAGERAIL_STATE_KEY: Buffer.alloc(32, 7).toString('base64') },
  },
});
