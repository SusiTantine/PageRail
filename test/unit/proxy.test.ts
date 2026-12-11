import { describe, expect, it } from 'vitest';
import { ProxyConfigError, proxyFromEnv, proxyLaunchOptions } from '../../src/browser/proxy.js';

describe('PAGERAIL_PROXY', () => {
  it('is off unless set', () => {
    expect(proxyFromEnv({})).toBeUndefined();
    expect(proxyFromEnv({ PAGERAIL_PROXY: '  ' })).toBeUndefined();
    expect(proxyLaunchOptions({})).toEqual({});
  });

  it('passes the server on and keeps this machine off the proxy', () => {
    expect(proxyFromEnv({ PAGERAIL_PROXY: 'http://127.0.0.1:7890' })).toEqual({
      server: 'http://127.0.0.1:7890', bypass: 'localhost,127.0.0.1,::1,[::1]',
    });
    expect(proxyLaunchOptions({ PAGERAIL_PROXY: 'socks5://127.0.0.1:7891/' })).toEqual({
      proxy: { server: 'socks5://127.0.0.1:7891', bypass: 'localhost,127.0.0.1,::1,[::1]' },
    });
  });

  it('adds extra bypass hosts and takes credentials out of the address', () => {
    expect(proxyFromEnv({
      PAGERAIL_PROXY: 'http://us%40er:p%3Ass@proxy.corp:3128',
      PAGERAIL_PROXY_BYPASS: ' .corp.example.com , 10.0.0.5,localhost',
    })).toEqual({
      server: 'http://proxy.corp:3128',
      bypass: 'localhost,127.0.0.1,::1,[::1],.corp.example.com,10.0.0.5',
      username: 'us@er',
      password: 'p:ss',
    });
  });

  it.each(['127.0.0.1:7890', 'ftp://127.0.0.1:21', 'socks5://u:p@127.0.0.1:7891', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890?x=1', 'not a url'])(
    'refuses %j with a clear message',
    (v) => {
      expect(() => proxyFromEnv({ PAGERAIL_PROXY: v })).toThrow(ProxyConfigError);
    },
  );
});
