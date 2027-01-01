'use server';
import { db } from '@/lib/db';
import { escapeLikePattern } from '@/lib/like-pattern';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { isAdminError, requireAdminAuth } from '@/lib/require-admin';
import { listReturnPath } from '@/lib/list-view-params';
import { firstZodError, uuidSchema } from '@/lib/validation/common';
import {
  engagementIdSchema,
  engagementScheduleSchema,
  updateEngagementSchema,
} from '@/lib/validation/engagement';
import { parseFormUuidList } from '@/lib/validation/form';
import { finishDetailDelete, finishDetailUpdate, finishScheduleUpdate, updateErrorCode } from '@/lib/detail-delete-form';

async function resolveClientId(clientId: string, clientName: string): Promise<string | null> {
  const trimmedName = clientName.trim();
  if (trimmedName) {
    let client = await db.orm.public.Client.where((c) => c.company.ilike(escapeLikePattern(trimmedName))).first();
    if (!client) {
      client = await db.orm.public.Client.create({ company: trimmedName });
    }
    return client.id;
  }
  if (clientId) return clientId;
  return null;
}

const RELATION_LIMITS = {
  trustedAgents: { max: 2, label: 'trusted agents' },
  contacts: { max: 6, label: 'contacts' },
  operators: { max: 6, label: 'operators' },
} as const;

function parseRelationIds(
  formData: FormData,
  key: keyof typeof RELATION_LIMITS
): { ok: true; ids: string[] } | { ok: false; error: string } {
  const parsed = parseFormUuidList(formData.getAll(key));
  if (!parsed.ok) return parsed;

  const { max, label } = RELATION_LIMITS[key];
  if (parsed.ids.length > max) {
    return { ok: false, error: `A maximum of ${max} ${label} is allowed.` };
  }

  return parsed;
}

export async function createEngagement(_prevState: unknown, formData: FormData) {
  const auth = await requireAdminAuth();
  if (isAdminError(auth)) return { error: 'Unauthorized' };

  const parsed = updateEngagementSchema.safeParse({
    codeName: formData.get('codeName'),
    clientId: formData.get('clientId'),
    clientName: formData.get('clientName'),
    type: formData.get('type'),
    location: formData.get('location'),
    focus: formData.get('focus'),
    status: formData.get('status'),
    objectives: formData.get('objectives'),
    targets: formData.get('targets'),
    exclusions: formData.get('exclusions'),
    notes: formData.get('notes'),
    chargeCode: formData.get('chargeCode'),
  });

  if (!parsed.success) {
    return { error: firstZodError(parsed.error) };
  }

  const operatorIds = parseRelationIds(formData, 'operators');
  if (!operatorIds.ok) return { error: operatorIds.error };

  const contactIds = parseRelationIds(formData, 'contacts');
  if (!contactIds.ok) return { error: contactIds.error };

  const trustedAgentIds = parseRelationIds(formData, 'trustedAgents');
  if (!trustedAgentIds.ok) return { error: trustedAgentIds.error };

  const {
    codeName,
    clientId: parsedClientId,
    clientName,
    type,
    location,
    focus,
    status,
    objectives,
    targets,
    exclusions,
    notes,
    chargeCode,
  } = parsed.data;

  try {
    const clientId = (await resolveClientId(parsedClientId, clientName)) ?? '';
    if (!clientId) return { error: 'A Client is required to create an engagement.' };

    await db.orm.public.Engagement.create({
      codeName,
      clientId,
      type,
      location,
      focus,
      status,
      objectives,
      targets,
      exclusions,
      notes: notes || null,
      chargeCode: chargeCode || null,
      ...(operatorIds.ids.length
        ? { operators: (r) => r.connect(operatorIds.ids.map((id) => ({ id }))) }
        : {}),
      ...(contactIds.ids.length
        ? { contacts: (r) => r.connect(contactIds.ids.map((id) => ({ id }))) }
        : {}),
      ...(trustedAgentIds.ids.length
        ? { trustedAgents: (r) => r.connect(trustedAgentIds.ids.map((id) => ({ id }))) }
        : {}),
    });
  } catch (e) {
    console.error(e);
    return { error: 'Failed to create engagement.' };
  }

  revalidatePath('/dashboard/engagements');
  redirect(listReturnPath(formData, '/dashboard/engagements'));
}

export async function updateEngagement(id: string, _prevState: unknown, formData: FormData) {
  const auth = await requireAdminAuth();
  if (isAdminError(auth)) return { error: 'Unauthorized' };

  const idParsed = engagementIdSchema.safeParse(id);
  if (!idParsed.success) {
    return { error: firstZodError(idParsed.error) };
  }

  const parsed = updateEngagementSchema.safeParse({
    codeName: formData.get('codeName'),
    clientId: formData.get('clientId'),
    clientName: formData.get('clientName'),
    type: formData.get('type'),
    location: formData.get('location'),
    focus: formData.get('focus'),
    status: formData.get('status'),
    objectives: formData.get('objectives'),
    targets: formData.get('targets'),
    exclusions: formData.get('exclusions'),
    notes: formData.get('notes'),
    chargeCode: formData.get('chargeCode'),
  });

  if (!parsed.success) {
    return { error: firstZodError(parsed.error) };
  }

  const operatorIds = parseRelationIds(formData, 'operators');
  if (!operatorIds.ok) return { error: operatorIds.error };

  const contactIds = parseRelationIds(formData, 'contacts');
  if (!contactIds.ok) return { error: contactIds.error };

  const trustedAgentIds = parseRelationIds(formData, 'trustedAgents');
  if (!trustedAgentIds.ok) return { error: trustedAgentIds.error };

  const {
    codeName,
    clientId: parsedClientId,
    clientName,
    type,
    location,
    focus,
    status,
    objectives,
    targets,
    exclusions,
    notes,
    chargeCode,
  } = parsed.data;

  try {
    let clientId = (await resolveClientId(parsedClientId, clientName)) ?? '';
    if (!clientId) {
      const existing = await db.orm.public.Engagement.where({ id: idParsed.data })
        .select('clientId')
        .first();
      clientId = existing?.clientId ?? '';
    }
    if (!clientId) return { error: 'A Client is required to update an engagement.' };

    await db.transaction(async (tx) => {
      // Replace the many-to-many links: clear the junction rows, then connect the new lists.
      await tx.orm.public.EngagementToOperator.where({ A: idParsed.data }).deleteAll();
      await tx.orm.public.EngagementContacts.where({ B: idParsed.data }).deleteAll();
      await tx.orm.public.TrustedAgents.where({ B: idParsed.data }).deleteAll();
      const updated = await tx.orm.public.Engagement.where({ id: idParsed.data }).updateFirst({
        codeName,
        clientId,
        chargeCode: chargeCode || null,
        type,
        location,
        status,
        focus,
        objectives,
        targets,
        exclusions,
        notes: notes || null,
        ...(operatorIds.ids.length
          ? { operators: (r) => r.connect(operatorIds.ids.map((relationId) => ({ id: relationId }))) }
          : {}),
        ...(contactIds.ids.length
          ? { contacts: (r) => r.connect(contactIds.ids.map((relationId) => ({ id: relationId }))) }
          : {}),
        ...(trustedAgentIds.ids.length
          ? { trustedAgents: (r) => r.connect(trustedAgentIds.ids.map((relationId) => ({ id: relationId }))) }
          : {}),
      });
      if (!updated) throw new Error('Engagement not found');
    });
    revalidatePath('/dashboard/engagements');
    return { success: 'Engagement updated successfully.' };
  } catch (e) {
    console.error(e);
    return { error: 'Failed to update engagement.' };
  }
}

export async function updateEngagementSchedule(id: string, formData: FormData) {
  const auth = await requireAdminAuth();
  if (isAdminError(auth)) return { error: 'Unauthorized' };

  const idParsed = engagementIdSchema.safeParse(id);
  if (!idParsed.success) {
    return { error: firstZodError(idParsed.error) };
  }

  const parsed = engagementScheduleSchema.safeParse({
    startPrep: formData.get('startPrep'),
    endPrep: formData.get('endPrep'),
    startRecon: formData.get('startRecon'),
    endRecon: formData.get('endRecon'),
    startTesting: formData.get('startTesting'),
    endTesting: formData.get('endTesting'),
    startReporting: formData.get('startReporting'),
    endReporting: formData.get('endReporting'),
    outbrief: formData.get('outbrief'),
  });

  if (!parsed.success) {
    return { error: firstZodError(parsed.error) };
  }

  try {
    const updated = await db.orm.public.Engagement.where({ id: idParsed.data }).updateFirst(parsed.data);
    if (!updated) throw new Error('Engagement not found');
    revalidatePath('/dashboard/engagements');
    revalidatePath('/dashboard');
    return { success: true };
  } catch (e) {
    console.error(e);
    return { error: 'Failed to update engagement schedule.' };
  }
}

export async function updateEngagementScheduleFromDetail(formData: FormData): Promise<void> {
  const id = formData.get('id')?.toString() ?? '';
  const result = await updateEngagementSchedule(id, formData);
  finishScheduleUpdate('/dashboard/engagements', formData, id, result, updateErrorCode(result.error), ['finding']);
}

export async function updateEngagementFromDetail(formData: FormData): Promise<void> {
  const id = formData.get('id')?.toString() ?? '';
  const result = await updateEngagement(id, {}, formData);
  finishDetailUpdate('/dashboard/engagements', formData, id, result, updateErrorCode(result.error), ['finding']);
}

export async function deleteEngagementFromDetail(formData: FormData): Promise<void> {
  const id = formData.get('id')?.toString() ?? '';
  const result = await deleteEngagement(id);
  const code = result.error?.includes('Unauthorized') ? 'unauthorized' : 'generic';
  finishDetailDelete('/dashboard/engagements', formData, id, result, code, ['finding']);
}

export async function deleteEngagement(id: string) {
  const auth = await requireAdminAuth();
  if (isAdminError(auth)) return { error: 'Unauthorized' };

  const idParsed = uuidSchema.safeParse(id);
  if (!idParsed.success) {
    return { error: firstZodError(idParsed.error) };
  }

  try {
    const deleted = await db.orm.public.Engagement.where({ id: idParsed.data }).deleteFirst();
    if (!deleted) throw new Error('Engagement not found');
    revalidatePath('/dashboard/engagements');
    return { success: true };
  } catch (e) {
    console.error(e);
    return { error: 'Failed to delete engagement.' };
  }
}
