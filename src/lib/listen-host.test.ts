import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { listenHost, nextEnvValue } from '../../scripts/listen-host.mjs';

describe('listenHost', () => {
  it('listens on every interface when proxy headers are not trusted', () => {
    assert.equal(listenHost(undefined, undefined), '0.0.0.0');
    assert.equal(listenHost(undefined, '0'), '0.0.0.0');
  });

  it('listens on loopback when TRUST_PROXY is enabled', () => {
    for (const value of ['1', 'true', ' YES ']) {
      assert.equal(listenHost(undefined, value), '127.0.0.1');
    }
  });

  it('keeps an explicit host', () => {
    assert.equal(listenHost('10.0.0.5', '1'), '10.0.0.5');
  });
});

describe('nextEnvValue', () => {
  it('prefers the process environment, then .env files in Next.js order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'listen-host-'));
    try {
      await writeFile(join(root, '.env'), 'TRUST_PROXY=0\n');
      assert.equal(nextEnvValue('TRUST_PROXY', 'start', root, {}), '0');
      await writeFile(join(root, '.env.local'), 'TRUST_PROXY=1\n');
      assert.equal(nextEnvValue('TRUST_PROXY', 'start', root, {}), '1');
      await writeFile(join(root, '.env.production.local'), 'TRUST_PROXY=yes\n');
      assert.equal(nextEnvValue('TRUST_PROXY', 'start', root, {}), 'yes');
      assert.equal(nextEnvValue('TRUST_PROXY', 'dev', root, {}), '1');
      assert.equal(nextEnvValue('TRUST_PROXY', 'start', root, { TRUST_PROXY: 'false' }), 'false');
      assert.equal(nextEnvValue('MISSING', 'start', root, {}), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
