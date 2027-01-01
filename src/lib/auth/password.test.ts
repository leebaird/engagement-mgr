import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as argon2 from 'argon2';

import {
  ARGON2_OPTIONS,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  passwordHashNeedsUpgrade,
  runPasswordVerification,
  validatePasswordComplexity,
} from './password';

describe('validatePasswordComplexity', () => {
  const valid = 'Aa1!' + 'x'.repeat(12);

  it('accepts a policy-compliant password within length bounds', () => {
    assert.equal(validatePasswordComplexity(valid).valid, true);
  });

  it('rejects passwords longer than MAX_PASSWORD_LENGTH', () => {
    const tooLong = `${valid}${'y'.repeat(MAX_PASSWORD_LENGTH)}`;
    const result = validatePasswordComplexity(tooLong);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes('at most')));
  });

  it('rejects passwords shorter than MIN_PASSWORD_LENGTH', () => {
    const result = validatePasswordComplexity('Aa1!');
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes(`at least ${MIN_PASSWORD_LENGTH}`)));
  });
});

describe('password verification capacity', () => {
  it('fails fast when all verification slots are occupied', async () => {
    const capacity = { active: 0, limit: 2 };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = runPasswordVerification(async () => blocked, capacity);
    const second = runPasswordVerification(async () => blocked, capacity);
    const rejected = await runPasswordVerification(async () => true, capacity);
    assert.deepEqual(rejected, { status: 'busy' });

    release();
    assert.equal((await first).status, 'completed');
    assert.equal((await second).status, 'completed');
    assert.equal(capacity.active, 0);
  });
});

describe('password hash cost', () => {
  it('flags hashes made with another cost for upgrade', async () => {
    const current = await argon2.hash('Correct-Horse-9!', ARGON2_OPTIONS);
    const older = await argon2.hash('Correct-Horse-9!', {
      type: argon2.argon2id,
      memoryCost: 2 ** 14,
      timeCost: 2,
    });
    assert.equal(passwordHashNeedsUpgrade(current), false);
    assert.equal(passwordHashNeedsUpgrade(older), true);
  });
});
