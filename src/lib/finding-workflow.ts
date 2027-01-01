import type { Queryable, Transaction } from '@/lib/db';
import { findingContent, WorkflowError } from '@/lib/reporting';

/** A finding with the relations that make up a revision's content. */
export function findingsWithRevisionData(q: Queryable) {
  return q.orm.public.Finding.include('engagementContext').include('screenshots', (screenshots) =>
    screenshots.orderBy([(s) => s.sortOrder.asc(), (s) => s.id.asc()])
  );
}

export type FindingWithRevisionData = NonNullable<
  Awaited<ReturnType<ReturnType<typeof findingsWithRevisionData>['first']>>
>;

export async function changeFinding(
  tx: Transaction,
  id: string,
  version: number,
  actorId: string,
  reason: string,
  change: (finding: FindingWithRevisionData) => Promise<void>
) {
  const previous = await findingsWithRevisionData(tx).where({ id }).first();
  if (!previous || previous.version !== version)
    throw new WorkflowError('This finding changed. Reload before saving.');
  if (version >= 1000)
    throw new WorkflowError(
      'This finding has reached its 1000-revision limit.'
    );
  const locked = await tx.orm.public.Finding.where({ id, version }).updateAndCount((finding, { fns }) => ({
    version: fns.raw`${finding.version} + 1`.returns('pg/int4@1'),
    reviewStatus: 'Draft',
  }));
  if (locked !== 1)
    throw new WorkflowError('This finding changed. Reload before saving.');
  await tx.orm.public.FindingRevision.upsert({
    create: {
      findingId: id,
      version,
      actorId,
      reason: 'Previous content',
      content: findingContent(previous),
    },
    update: {},
    conflictOn: ['findingId', 'version'],
  });
  await change(previous);
  const current = await findingsWithRevisionData(tx).where({ id }).firstOrThrow();
  await tx.orm.public.FindingRevision.create({
    findingId: id,
    version: current.version,
    actorId,
    reason,
    content: findingContent(current),
  });
  return current;
}
