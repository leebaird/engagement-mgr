'use server';

import { z } from 'zod';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { db } from '@/lib/db';
import { requireAuth, isAuthError } from '@/lib/require-auth';
import {
  contentFields,
  findingContentSchema,
  versionSchema,
} from '@/lib/reporting';
import { logAuditEvent } from '@/lib/audit-log';
import { assertFindingCreationCapacity } from '@/lib/finding-capacity';
import { listReturnPath } from '@/lib/list-view-params';

export async function saveTemplate(form: FormData): Promise<void> {
  const actor = await requireAuth();
  if (isAuthError(actor)) redirect('/login');
  // Curated library maintenance is administrative; all users may propose new templates.
  if (form.get('id') && actor.role !== 'Admin')
    redirect('/dashboard/templates?error=permission');
  let id = '';
  try {
    const content = findingContentSchema.parse({
      ...Object.fromEntries(contentFields.map((k) => [k, form.get(k) ?? ''])),
      observation: '',
      affectedHosts: '',
    });
    const approved = actor.role === 'Admin' && form.get('approved') === 'on';
    const data = {
      title: content.title,
      category: content.category,
      severity: content.severity,
      content,
      approved,
    };
    if (form.get('id')) {
      id = z.uuid().parse(form.get('id'));
      const version = versionSchema.parse(form.get('version'));
      const count = await db.orm.public.FindingTemplate.where({ id, version }).updateAndCount(
        (template, { fns }) => ({
          ...data,
          version: fns.raw`${template.version} + 1`.returns('pg/int4@1'),
        })
      );
      if (count !== 1) throw new Error('Conflict');
    } else {
      await db.orm.public.FindingTemplate.create(data);
    }
  } catch {
    redirect('/dashboard/templates?error=save');
  }
  await logAuditEvent('template.save', actor.userId, 'success');
  revalidatePath('/dashboard/templates');
  if (!form.get('id') && actor.role !== 'Admin') {
    redirect('/dashboard/templates?proposed=1');
  }
  redirect(listReturnPath(form, '/dashboard/templates'));
}

export async function useTemplate(form: FormData): Promise<void> {
  const actor = await requireAuth();
  if (isAuthError(actor)) redirect('/login');
  let id = '';
  try {
    const templateId = z.uuid().parse(form.get('templateId'));
    const engagementId = z.uuid().parse(form.get('engagementId'));
    const finding = await db.transaction(async (tx) => {
      const template = await tx.orm.public.FindingTemplate.where({
        id: templateId,
        approved: true,
      }).firstOrThrow();
      await assertFindingCreationCapacity(tx, engagementId, 1);
      const {
        observation: _observation,
        affectedHosts: _hosts,
        supportingLinks,
        ...content
      } = findingContentSchema.parse(template.content);
      return tx.orm.public.Finding.create({
        ...content,
        supportingData: supportingLinks,
        engagementId,
        authorId: actor.userId,
        templateId,
        engagementContext: (c) => c.create({ engagementId }),
      });
    });
    id = finding.id;
  } catch {
    redirect('/dashboard/templates?error=use');
  }
  revalidatePath('/dashboard', 'layout');
  redirect(`/dashboard/findings/${id}/write`);
}
