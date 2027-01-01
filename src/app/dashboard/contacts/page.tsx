import { db } from '@/lib/db';
import { orderByField } from '@prisma/orm-postgres/orm-client';
import { requireDashboardSession } from '@/lib/require-auth';
import Link from 'next/link';
import { buildDetailHrefs, buildPathQuery, buildSortHrefs } from '@/lib/list-view-params';
import { DetailEyeLink } from '@/components/DetailEyeLink';
import { ContactsClient } from './ContactsClient';
import { ContactDetailButton } from './ContactDetailButton';
import { formatPhone } from '@/lib/format';
import { sortContactsByClient, sortContactsByTitle } from '@/lib/contact-title-sort';

export default async function ContactsPage({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string; dir?: string; create?: string; detail?: string; edit?: string; delete?: string; deleteError?: string; saveError?: string }>;
}) {
  const session = await requireDashboardSession();
  const isAdmin = session.role === 'Admin';
  const { sort, dir, create, detail, edit, delete: deleteConfirm, deleteError, saveError } = await searchParams;
  const listParams = { sort, dir };
  const currentParams = { sort, dir, create, detail, edit, delete: deleteConfirm, deleteError, saveError };
  const addHref = isAdmin
    ? buildPathQuery('/dashboard/contacts', listParams, { create: '1', detail: null })
    : undefined;
  const createCloseHref = buildPathQuery('/dashboard/contacts', listParams, { create: null });
  const listCloseHref = buildPathQuery('/dashboard/contacts', listParams, { detail: null, edit: null, delete: null, deleteError: null, saveError: null });

  const validSortColumns = ['name', 'title', 'email', 'phoneNumber', 'client'];
  const sortCol = sort && validSortColumns.includes(sort) ? sort : 'name';
  const sortDir = dir === 'desc' ? 'desc' : 'asc';

  type ContactOrderBy = 'phone' | 'name' | 'email';
  let orderBy: ContactOrderBy | undefined;
  if (sortCol === 'title' || sortCol === 'client') {
    orderBy = undefined;
  } else if (sortCol === 'phoneNumber') {
    orderBy = 'phone';
  } else if (sortCol === 'name') {
    orderBy = 'name';
  } else {
    orderBy = 'email';
  }

  // Single query. Title and client sorts finish in memory.
  const contactsRaw = await db.orm.public.Contact.include('client')
    .with((q) => orderBy !== undefined && q.orderBy(orderByField(db.orm.public.Contact, orderBy, sortDir, ['phone', 'name', 'email'])))
    .all();
  const contacts =
    sortCol === 'title'
      ? sortContactsByTitle(contactsRaw, sortDir)
      : sortCol === 'client'
        ? sortContactsByClient(contactsRaw, sortDir)
        : contactsRaw;

  const needsClients = (isAdmin && create === '1') || Boolean(detail);
  const clients = needsClients
    ? await db.orm.public.Client.orderBy((c) => c.company.asc()).all()
    : [];

  const sortHrefs = buildSortHrefs('/dashboard/contacts', currentParams, sortCol, sortDir);

  const detailContact = detail ? contacts.find((contact) => contact.id === detail) : undefined;
  const detailHrefs = detailContact ? buildDetailHrefs('/dashboard/contacts', listParams, detailContact.id) : null;

  return (
    <>
      {detailContact ? (
        <ContactDetailButton
          contact={detailContact}
          clients={clients}
          isAdmin={isAdmin}
          isDetailOpen
          isEditing={edit === '1'}
          showDeleteConfirm={deleteConfirm === '1'}
          showLink={false}
          detailHref={detailHrefs!.view}
          editHref={detailHrefs!.edit}
          deleteConfirmHref={detailHrefs!.deleteConfirm}
          viewHref={detailHrefs!.view}
          closeHref={listCloseHref}
          deleteError={deleteError}
          saveError={saveError}
          sort={sort}
          dir={dir}
        />
      ) : null}
      <ContactsClient
        clients={clients}
        isAdmin={isAdmin}
        addHref={addHref}
        showCreateModal={isAdmin && create === '1'}
        createCloseHref={createCloseHref}
      >
      <div className="glass-panel glass-panel--padded">
        {contacts.length === 0 ? (
          <p style={{ margin: 0, color: 'var(--text-muted)', textAlign: 'center', padding: '1rem 0' }}>
            {isAdmin ? (
              <>No contacts yet. Click <strong style={{ color: 'var(--text-main)' }}>New Contact</strong> to add one.</>
            ) : (
              'No contacts yet.'
            )}
          </p>
        ) : (
        <table className="data-table">
          <colgroup>
            <col style={{ width: '18.3%' }} />
            <col style={{ width: '274px' }} />
            <col style={{ width: '130px' }} />
            <col style={{ width: '190px' }} />
            <col />
            <col style={{ width: '48px' }} />
          </colgroup>
          <thead>
            <tr>
              <th>
                <Link href={sortHrefs.href('name')} className="sort-link">Name{sortHrefs.icon('name')}</Link>
              </th>
              <th>
                <Link href={sortHrefs.href('title')} className="sort-link">Title{sortHrefs.icon('title')}</Link>
              </th>
              <th>
                <Link href={sortHrefs.href('client')} className="sort-link">Client{sortHrefs.icon('client')}</Link>
              </th>
              <th style={{ paddingLeft: '3.5rem' }}>
                <Link href={sortHrefs.href('phoneNumber')} className="sort-link">Phone{sortHrefs.icon('phoneNumber')}</Link>
              </th>
              <th>
                <Link href={sortHrefs.href('email')} className="sort-link">Email{sortHrefs.icon('email')}</Link>
              </th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {contacts.map(c => (
              <tr key={c.id}>
                <td style={{ fontWeight: 500 }}>{c.name}</td>
                <td>{c.title || ''}</td>
                <td>{c.client.company}</td>
                <td className="cell-numeric" style={{ paddingLeft: '3.5rem' }}>{formatPhone(c.phone)}</td>
                <td>{c.email || ''}</td>
                <td className="table-action-cell">
                  <DetailEyeLink href={buildPathQuery('/dashboard/contacts', listParams, { detail: c.id, create: null })} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </div>
      </ContactsClient>
    </>
  );
}
