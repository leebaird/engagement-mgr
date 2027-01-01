import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isTrustProxyEnabled, resolveClientIp } from './request-client-ip';

describe('isTrustProxyEnabled', () => {
  it('is disabled by default', () => {
    assert.equal(isTrustProxyEnabled({}), false);
    assert.equal(isTrustProxyEnabled({ TRUST_PROXY: '' }), false);
    assert.equal(isTrustProxyEnabled({ TRUST_PROXY: '0' }), false);
    assert.equal(isTrustProxyEnabled({ TRUST_PROXY: 'false' }), false);
  });

  it('accepts common truthy values', () => {
    assert.equal(isTrustProxyEnabled({ TRUST_PROXY: '1' }), true);
    assert.equal(isTrustProxyEnabled({ TRUST_PROXY: 'true' }), true);
    assert.equal(isTrustProxyEnabled({ TRUST_PROXY: 'YES' }), true);
  });
});

describe('resolveClientIp', () => {
  it('ignores proxy headers when trustProxy is false', () => {
    assert.equal(
      resolveClientIp({
        trustProxy: false,
        forwardedFor: '203.0.113.50',
        realIp: '198.51.100.10',
      }),
      'direct'
    );
  });

  it('uses the right-most X-Forwarded-For entry when trustProxy is true', () => {
    assert.equal(
      resolveClientIp({
        trustProxy: true,
        forwardedFor: '203.0.113.50',
        realIp: '198.51.100.10',
      }),
      '203.0.113.50'
    );
    assert.equal(
      resolveClientIp({
        trustProxy: true,
        forwardedFor: '203.0.113.50, 198.51.100.7 ,',
        realIp: null,
      }),
      '198.51.100.7'
    );
  });

  it('ignores client-supplied entries that a proxy appended to', () => {
    const proxySawClient = '198.51.100.7';
    for (const spoofed of ['1.1.1.1', '2.2.2.2', '10.0.0.1, 3.3.3.3']) {
      assert.equal(
        resolveClientIp({
          trustProxy: true,
          forwardedFor: `${spoofed}, ${proxySawClient}`,
          realIp: null,
        }),
        proxySawClient
      );
    }
  });

  it('falls back to X-Real-IP when X-Forwarded-For is absent', () => {
    assert.equal(
      resolveClientIp({
        trustProxy: true,
        forwardedFor: null,
        realIp: '198.51.100.10',
      }),
      '198.51.100.10'
    );
  });

  it('returns unknown when trusted proxy headers are empty', () => {
    assert.equal(
      resolveClientIp({
        trustProxy: true,
        forwardedFor: '  , ',
        realIp: null,
      }),
      'unknown'
    );
    assert.equal(
      resolveClientIp({
        trustProxy: true,
        forwardedFor: null,
        realIp: null,
      }),
      'unknown'
    );
  });
});
