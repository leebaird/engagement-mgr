'use server';

import { db, type Transaction } from '@/lib/db';
import * as argon2 from 'argon2';
import { isAdminError, requireAdminAuth } from '@/lib/require-admin';
import { validatePasswordComplexity, ARGON2_OPTIONS } from '@/lib/auth/password';
import { firstZodError, userIdSchema } from '@/lib/validation/common';
import { createUserSchema, updateUserSchema } from '@/lib/validation/user';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { finishDetailDelete, finishDetailUpdate, updateErrorCode } from '@/lib/detail-delete-form';
import { listReturnPath } from '@/lib/list-view-params';
import { logAuditEvent } from '@/lib/audit-log';

class LastAdminError extends Error {}

async function wouldRemoveLastAdmin(
  tx: Transaction,
  userId: string,
  newRole: 'Admin' | 'User'
): Promise<boolean> {
  const user = await tx.orm.public.User.where({ id: userId }).select('role').first();
  if (!user || user.role !== 'Admin' || newRole === 'Admin') {
    return false;
  }
  const { count: adminCount } = await tx.orm.public.User.where({ role: 'Admin' }).aggregate((u) => ({
    count: u.count(),
  }));
  return adminCount <= 1;
}

export async function createUser(_prevState: unknown, formData: FormData) {
  const auth = await requireAdminAuth();
  if (isAdminError(auth)) {
    return { error: 'Unauthorized: Only admins can create users.' };
  }

  const parsed = createUserSchema.safeParse({
    username: formData.get('username'),
    password: formData.get('password'),
    role: formData.get('role'),
  });

  if (!parsed.success) {
    return {
      error: firstZodError(parsed.error),
      fields: {
        username: String(formData.get('username') ?? ''),
        role: String(formData.get('role') ?? ''),
      },
    };
  }

  const { username, password, role } = parsed.data;
  let createdUserId = '';

  const complexity = validatePasswordComplexity(password);
  if (!complexity.valid) {
    return { error: 'The password must be at least 16 characters long, contain at least one uppercase letter, one number, and one symbol.', fields: { username, role } };
  }

  try {
    const existing = await db.orm.public.User.where({ username }).first();
    if (existing) {
      return { error: 'Username already exists.', fields: { username, role } };
    }

    const passwordHash = await argon2.hash(password, ARGON2_OPTIONS);

    createdUserId = (await db.orm.public.User.select('id').create({
      username,
      passwordHash,
      role,
      lastPasswordChange: new Date(0), // Force password change on first login
    })).id;
  } catch {
    await logAuditEvent('user.create', auth.userId, 'failure', { role });
    return { error: 'Failed to create user.', fields: { username, role } };
  }

  await logAuditEvent('user.create', auth.userId, 'success', { targetUserId: createdUserId, role });
  revalidatePath('/dashboard/users');
  redirect(listReturnPath(formData, '/dashboard/users'));
}

export async function updateUser(id: string, _prevState: unknown, formData: FormData) {
  const auth = await requireAdminAuth();
  if (isAdminError(auth)) {
    return { error: 'Unauthorized: Only admins can update users.' };
  }

  const idParsed = userIdSchema.safeParse(id);
  if (!idParsed.success) {
    return { error: firstZodError(idParsed.error) };
  }

  const parsed = updateUserSchema.safeParse({
    username: formData.get('username'),
    password: formData.get('password'),
    role: formData.get('role'),
  });

  if (!parsed.success) {
    return { error: firstZodError(parsed.error) };
  }

  const { username, password, role } = parsed.data;
  const auditDetails = { targetUserId: idParsed.data, role, passwordReset: Boolean(password) };

  try {
    const existing = await db.orm.public.User.where({ username })
      .where((u) => u.id.neq(idParsed.data))
      .first();
    if (existing) {
      return { error: 'Username already exists.' };
    }

    const data: {
      username: string;
      role: 'Admin' | 'User';
      passwordHash?: string;
      lastPasswordChange?: Date;
    } = {
      username,
      role,
    };

    if (password) {
      const complexity = validatePasswordComplexity(password);
      if (!complexity.valid) {
        return { error: 'The password must be at least 16 characters long, contain at least one uppercase letter, one number, and one symbol.' };
      }
      const passwordHash = await argon2.hash(password, ARGON2_OPTIONS);
      data.passwordHash = passwordHash;
      data.lastPasswordChange = new Date(0); // Force password change on next login
    }

    await db.transaction(async (tx) => {
      if (await wouldRemoveLastAdmin(tx, idParsed.data, role)) {
        throw new LastAdminError();
      }
      const updated = await tx.orm.public.User.where({ id: idParsed.data }).updateFirst(data);
      if (!updated) throw new Error('User not found');
      if (password) {
        await tx.orm.public.Session.where({ userId: idParsed.data }).deleteAll();
      }
    }, { isolationLevel: 'Serializable' });

    await logAuditEvent('user.update', auth.userId, 'success', auditDetails);
    revalidatePath('/dashboard/users');
    return { success: 'User updated successfully.' };
  } catch (err) {
    await logAuditEvent('user.update', auth.userId, 'failure', auditDetails);
    if (err instanceof LastAdminError) {
      return { error: 'Cannot remove the last admin account.' };
    }
    console.error(err);
    return { error: 'Failed to update user.' };
  }
}

export async function updateUserFromDetail(formData: FormData): Promise<void> {
  const id = formData.get('id')?.toString() ?? '';
  const result = await updateUser(id, {}, formData);
  finishDetailUpdate('/dashboard/users', formData, id, result, updateErrorCode(result.error));
}

export async function deleteUserFromDetail(formData: FormData): Promise<void> {
  const id = formData.get('id')?.toString() ?? '';
  const result = await deleteUser(id);
  let code = 'generic';
  if (result.error?.includes('last admin')) code = 'last-admin';
  else if (result.error?.includes('yourself')) code = 'self';
  else if (result.error?.includes('Unauthorized')) code = 'unauthorized';
  finishDetailDelete('/dashboard/users', formData, id, result, code);
}

export async function deleteUser(id: string) {
  const session = await requireAdminAuth();
  if (isAdminError(session)) {
    return { error: 'Unauthorized' };
  }

  const idParsed = userIdSchema.safeParse(id);
  if (!idParsed.success) {
    return { error: firstZodError(idParsed.error) };
  }

  const userId = idParsed.data;

  // Prevent users from deleting themselves
  if (session.userId === userId) {
    return { error: 'You cannot delete yourself.' };
  }

  try {
    await db.transaction(async (tx) => {
      if (await wouldRemoveLastAdmin(tx, userId, 'User')) {
        throw new LastAdminError();
      }
      const deleted = await tx.orm.public.User.where({ id: userId }).deleteFirst();
      if (!deleted) throw new Error('User not found');
    }, { isolationLevel: 'Serializable' });

    await logAuditEvent('user.delete', session.userId, 'success', { targetUserId: userId });
    revalidatePath('/dashboard/users');
    return { success: true };
  } catch (err) {
    await logAuditEvent('user.delete', session.userId, 'failure', { targetUserId: userId });
    if (err instanceof LastAdminError) {
      return { error: 'Cannot delete the last admin account.' };
    }
    console.error(err);
    return { error: 'Failed to delete user.' };
  }
}
