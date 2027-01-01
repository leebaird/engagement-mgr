import type { Transaction } from '@/lib/db';
import { WorkflowError } from '@/lib/reporting';

export const MAX_TOTAL_FINDINGS = 10_000;
export const MAX_FINDINGS_PER_ENGAGEMENT = 500;
const FINDING_CAPACITY_LOCK_ID = 1_394_517_094;

export function assertFindingCapacityCounts(options: {
  totalFindings: number;
  engagementFindings: number;
  newFindings: number;
  hasEngagement: boolean;
}): void {
  if (options.newFindings < 1) return;
  if (options.totalFindings + options.newFindings > MAX_TOTAL_FINDINGS) {
    throw new WorkflowError(
      `The application can contain at most ${MAX_TOTAL_FINDINGS} findings.`
    );
  }
  if (
    options.hasEngagement &&
    options.engagementFindings + options.newFindings > MAX_FINDINGS_PER_ENGAGEMENT
  ) {
    throw new WorkflowError(
      `An engagement can contain at most ${MAX_FINDINGS_PER_ENGAGEMENT} findings.`
    );
  }
}

export async function assertFindingCreationCapacity(
  tx: Transaction,
  engagementId: string | null | undefined,
  newFindings: number
): Promise<void> {
  if (newFindings < 1) return;
  await tx.execute(
    tx.raw.sql`SELECT pg_advisory_xact_lock(${FINDING_CAPACITY_LOCK_ID}::integer)`.affectedCount().build()
  );
  const { totalFindings } = await tx.orm.public.Finding.aggregate((finding) => ({
    totalFindings: finding.count(),
  }));
  const engagementFindings = engagementId
    ? (
        await tx.orm.public.Finding.where({ engagementId }).aggregate((finding) => ({
          count: finding.count(),
        }))
      ).count
    : 0;
  assertFindingCapacityCounts({
    totalFindings,
    engagementFindings,
    newFindings,
    hasEngagement: Boolean(engagementId),
  });
}
