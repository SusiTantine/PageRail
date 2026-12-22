import { describe, expect, it } from 'vitest';
import { ProxyConfigError, proxyFromEnv, upstreamFromEnv } from '../../src/browser/proxy.js';

describe('PAGERAIL_PROXY', () => {
  it('is off unless set', () => {
    expect(proxyFromEnv({})).toBeUndefined();
    expect(proxyFromEnv({ PAGERAIL_PROXY: '  ' })).toBeUndefined();
    expect(upstreamFromEnv({})).toBeUndefined();
  });

  it('passes the server on and keeps this machine off the proxy', () => {
    expect(proxyFromEnv({ PAGERAIL_PROXY: 'http://127.0.0.1:7890' })).toEqual({
      server: 'http://127.0.0.1:7890', bypass: 'localhost,127.0.0.1,::1,[::1]', needsPassword: false,
    });
    expect(proxyFromEnv({ PAGERAIL_PROXY: 'socks5://127.0.0.1:7891/' })).toEqual({
      server: 'socks5://127.0.0.1:7891', bypass: 'localhost,127.0.0.1,::1,[::1]', needsPassword: false,
    });
  });

  it('adds extra bypass hosts; only the upstream address has the credentials', () => {
    const env = { PAGERAIL_PROXY: 'http://us%40er:p%3Ass@proxy.corp:3128', PAGERAIL_PROXY_BYPASS: ' .corp.example.com , 10.0.0.5,localhost' };
    expect(new URL(upstreamFromEnv(env)!.url)).toMatchObject({ username: 'us%40er', password: 'p%3Ass', host: 'proxy.corp:3128' });
    expect(proxyFromEnv(env)).toEqual({
      server: 'http://proxy.corp:3128',
      bypass: 'localhost,127.0.0.1,::1,[::1],.corp.example.com,10.0.0.5',
      needsPassword: true,
    });
  });

  it.each(['127.0.0.1:7890', 'ftp://127.0.0.1:21', 'socks5://u:p@127.0.0.1:7891', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890?x=1', 'not a url'])(
    'refuses %j with a clear message',
    (v) => {
      expect(() => proxyFromEnv({ PAGERAIL_PROXY: v })).toThrow(ProxyConfigError);
    },
  );

  it.each(['ftp://user:s3cret@h:21', 'socks5://user:s3cret@h:1', 'http://user:s3cret@h:1/path', 'http://user:s3cret@h:99999', 'user:s3cret@h:1'])(
    'says what is wrong with a bad address without repeating the password (%#)',
    (v) => {
      let message = '';
      try {
        proxyFromEnv({ PAGERAIL_PROXY: v });
      } catch (e) {
        message = `${String(e)} ${JSON.stringify(e)} ${(e as Error).stack} ${String((e as Error).cause)}`;
      }
      expect(message).toMatch(/PAGERAIL_PROXY|代理/);
      expect(message).not.toContain('s3cret');
    },
  );

  it('bypasses by exact host, suffix and port', () => {
    const { bypasses } = upstreamFromEnv({ PAGERAIL_PROXY: 'http://p:1', PAGERAIL_PROXY_BYPASS: '.corp.example,*.lab.example,one.example:8443' })!;
    for (const [h, p] of [['localhost', 1], ['127.0.0.1', 1], ['[::1]', 1], ['a.corp.example', 1], ['corp.example', 1], ['b.lab.example', 1], ['one.example', 8443], ['ONE.example', 8443]] as const) expect(bypasses(h, p), h).toBe(true);
    for (const [h, p] of [['one.example', 443], ['x.one.example', 8443], ['corp.example.evil', 1], ['notcorp.example', 1], ['xlocalhost', 1]] as const) expect(bypasses(h, p), h).toBe(false);
  });
});
