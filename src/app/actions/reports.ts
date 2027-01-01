'use server';

import { z } from 'zod';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { db } from '@/lib/db';
import { requireAuth, isAuthError } from '@/lib/require-auth';
import { withUploadsMaintenanceLock } from '@/lib/screenshot-storage';
import {
  assertReportBlueprintUnchanged,
  collectEngagementReport,
  finishEngagementReport,
  readReportEvidence,
} from '@/lib/report-service';
import { WorkflowError } from '@/lib/reporting';
import { logAuditEvent } from '@/lib/audit-log';
import { consumeRateLimitAttempt } from '@/lib/auth/login-rate-limit';
import { withReportRenderCapacity } from '@/lib/report-render-capacity';

export async function saveReport(form: FormData): Promise<void> {
  const actor = await requireAuth();
  if (isAuthError(actor)) redirect('/login');
  const id = z.uuid().safeParse(form.get('engagementId'));
  if (!id.success) redirect('/dashboard/reports');
  let error = '';
  try {
    const title = z.string().trim().min(1).max(200).parse(form.get('title'));
    const executiveSummary = z
      .string()
      .max(10000)
      .parse(form.get('executiveSummary'));
    const version = z.coerce
      .number()
      .int()
      .min(0)
      .max(2147483646)
      .parse(form.get('version'));
    const selected = z
      .array(z.uuid())
      .min(1)
      .max(100)
      .parse(form.getAll('findingId'));
    const findingIds = [...new Set(selected)].sort((a, b) => {
      const order = (key: string) =>
        z.coerce
          .number()
          .int()
          .min(0)
          .max(10000)
          .parse(form.get(`order-${key}`));
      return order(a) - order(b);
    });
    await db.transaction(async (tx) => {
      if (
        (
          await tx.orm.public.Finding.where({ engagementId: id.data })
            .where((finding) => finding.id.in(findingIds))
            .aggregate((finding) => ({ count: finding.count() }))
        ).count !== findingIds.length
      )
        throw new WorkflowError('Select findings from this engagement only.');
      const data = { title, executiveSummary, findingIds };
      if (!version)
        await tx.orm.public.EngagementReport.create({
          engagementId: id.data,
          ...data,
        });
      else if (
        (await tx.orm.public.EngagementReport.where({
          engagementId: id.data,
          version,
        }).updateAndCount((report, { fns }) => ({
          ...data,
          version: fns.raw`${report.version} + 1`.returns('pg/int4@1'),
        }))) !== 1
      )
        throw new WorkflowError(
          'The report changed in another tab. Reload before saving.'
        );
    });
  } catch (e) {
    error =
      e instanceof WorkflowError
        ? e.message
        : 'Could not save the report. Check the fields and reload if another user changed it.';
  }
  revalidatePath('/dashboard/reports');
  redirect(
    `/dashboard/reports?engagement=${id.data}${error ? `&message=${encodeURIComponent(error)}` : '&saved=1'}`
  );
}

export async function issueReport(form: FormData): Promise<void> {
  const actor = await requireAuth();
  if (isAuthError(actor) || actor.role !== 'Admin')
    redirect('/dashboard/reports');
  const id = z.uuid().safeParse(form.get('engagementId'));
  if (!id.success) redirect('/dashboard/reports');
  let error = '';
  try {
    const version = z.coerce.number().int().min(1).parse(form.get('version'));
    if (
      !(
        await consumeRateLimitAttempt(`report-issue:${actor.userId}`, {
          maxAttempts: 5,
          windowMs: 60000,
        })
      ).allowed
    )
      throw new WorkflowError('Please wait before issuing another report.');
    if (form.get('confirm') !== 'on')
      throw new WorkflowError('Confirm that this report is ready to issue.');
    const blueprint = await db.transaction(
      async (tx) => {
        const settings = await tx.orm.public.EngagementReport.where({
          engagementId: id.data,
        }).firstOrThrow();
        if (settings.version !== version)
          throw new WorkflowError(
            'Report settings changed. Preview the current report before issuing.'
          );
        const { count } = await tx.orm.public.IssuedReport.where({
          engagementId: id.data,
        }).aggregate((report) => ({ count: report.count() }));
        if (count >= 50)
          throw new WorkflowError(
            'This engagement has reached the 50 issued-report limit.'
          );
        const totals = await tx.query(
          tx.raw.sql`SELECT COALESCE(SUM(octet_length("pdf")), 0)::bigint AS bytes FROM "IssuedReport"`
            .returnsRow({ bytes: 'pg/int8@1' })
            .build()
        );
        if (Number(totals[0].bytes) > 1024 * 1024 * 1024 - 25 * 1024 * 1024)
          throw new WorkflowError('Issued report storage limit reached.');
        return collectEngagementReport(tx, id.data, true);
      },
      { isolationLevel: 'Serializable', timeout: 15000 }
    );
    const rendered = await withReportRenderCapacity(actor.userId, async () => {
      const rawEvidence = await withUploadsMaintenanceLock(() =>
        readReportEvidence(blueprint.evidence)
      );
      return finishEngagementReport(blueprint, rawEvidence, true);
    });
    await db.transaction(
      async (tx) => {
        const settings = await tx.orm.public.EngagementReport.where({
          engagementId: id.data,
        }).firstOrThrow();
        if (settings.version !== version)
          throw new WorkflowError(
            'Report settings changed. Preview the current report before issuing.'
          );
        assertReportBlueprintUnchanged(
          blueprint,
          await collectEngagementReport(tx, id.data, true)
        );
        const { count } = await tx.orm.public.IssuedReport.where({
          engagementId: id.data,
        }).aggregate((report) => ({ count: report.count() }));
        if (count >= 50)
          throw new WorkflowError(
            'This engagement has reached the 50 issued-report limit.'
          );
        await tx.orm.public.IssuedReport.create({
          engagementId: id.data,
          version: count + 1,
          issuedBy: actor.userId,
          ...rendered,
          pdf: new Uint8Array(rendered.pdf),
        });
      },
      { isolationLevel: 'Serializable', timeout: 15000 }
    );
  } catch (e) {
    error =
      e instanceof WorkflowError
        ? e.message
        : 'Report could not be issued. Check evidence files and retry; concurrent edits require a fresh preview.';
  }
  await logAuditEvent(
    'report.issue',
    actor.userId,
    error ? 'failure' : 'success'
  );
  revalidatePath('/dashboard/reports');
  redirect(
    `/dashboard/reports?engagement=${id.data}${error ? `&message=${encodeURIComponent(error)}` : '&issued=1'}`
  );
}
