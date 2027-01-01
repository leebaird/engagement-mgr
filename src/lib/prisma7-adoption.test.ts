import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import contractJson from '../prisma/contract.json' with { type: 'json' };
import {
  AdoptionRefusedError,
  contractEnums,
  planEnumRepairs,
  readLegacyMigrations,
} from './prisma7-adoption';

describe('Prisma 7 adoption', () => {
  it('reads every enum from the emitted contract', () => {
    const enums = new Map(contractEnums(contractJson).map((e) => [e.typeName, e.members]));
    assert.deepEqual(enums.get('EngagementStatus'), ['Prep', 'Recon', 'Testing', 'Reporting', 'Outbrief', 'Complete']);
    assert.equal(enums.size, 6);
  });

  it('rebuilds only enums that differ, and reports labels the contract dropped', () => {
    const repairs = planEnumRepairs(
      [
        { typeName: 'Role', members: ['Admin', 'User'] },
        { typeName: 'EngagementStatus', members: ['Prep', 'Recon', 'Testing'] },
        { typeName: 'EngagementType', members: ['AI', 'Multi'] },
      ],
      new Map([
        ['Role', ['Admin', 'User']],
        ['EngagementStatus', ['Recon', 'Prep', 'Testing']],
        ['EngagementType', ['AI', 'SOCIAL_ENGINEERING', 'Multi']],
      ])
    );
    assert.deepEqual(
      repairs.map(({ typeName, extra, missing }) => ({ typeName, extra, missing })),
      [
        { typeName: 'EngagementStatus', extra: [], missing: [] },
        { typeName: 'EngagementType', extra: ['SOCIAL_ENGINEERING'], missing: [] },
      ]
    );
  });

  it('refuses a database that lacks one of the contract enums', () => {
    assert.throws(
      () => planEnumRepairs([{ typeName: 'Role', members: ['Admin'] }], new Map()),
      AdoptionRefusedError
    );
  });

  it('ships every Prisma 7 migration in order with its checksum', async () => {
    const migrations = await readLegacyMigrations(resolve('prisma/prisma7-migrations'));
    assert.equal(migrations.length, 24);
    assert.equal(migrations[0].name, '20260512231458_init');
    assert.equal(migrations.at(-1)?.name, '20261004180000_engagement_status_outbrief');
    assert.ok(migrations.every((migration) => /^[0-9a-f]{64}$/.test(migration.checksum)));
  });
});
