import { db } from '@/lib/db';
import { requireDashboardSession } from '@/lib/require-auth';
import { reviewStatuses } from '@/lib/reporting';
import { PageHeader } from '@/components/PageHeader';

export default async function ReviewsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; mine?: string }>;
}) {
  const actor = await requireDashboardSession();
  const params = await searchParams;
  const status =
    params.status === ''
      ? undefined
      : reviewStatuses.find((s) => s === params.status) ?? 'Ready';
  const findings = await db.orm.public.Finding
    .with((q) => status && q.where({ reviewStatus: status }))
    .where((f) => f.engagementId.isNotNull())
    .with((q) => params.mine === '1' && q.where({ reviewerId: actor.userId }))
    .select('id', 'title', 'version', 'severity')
    .include('engagement', (engagement) => engagement.select('codeName'))
    .include('author', (author) => author.select('username'))
    .include('reviewer', (reviewer) => reviewer.select('username'))
    .orderBy((f) => f.updatedAt.asc())
    .limit(100)
    .all();
  return (
    <div className="page-container">
      <PageHeader title="Finding Reviews" showAddButton={false} />
      <form method="get" className="writing-toolbar">
        <select name="status" className="form-input" defaultValue={status ?? ''}>
          <option value=""></option>
          {reviewStatuses.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <label>
          <input
            type="checkbox"
            name="mine"
            value="1"
            defaultChecked={params.mine === '1'}
          />{' '}
          Assigned to me
        </label>
        <button className="btn-secondary">Filter</button>
      </form>
      <div className="glass-panel glass-panel--padded">
        <p>Showing up to 100 findings, oldest changes first.</p>
        <table className="data-table">
          <thead>
            <tr>
              <th>Finding</th>
              <th>Engagement</th>
              <th>Severity</th>
              <th>Author</th>
              <th>Reviewer</th>
            </tr>
          </thead>
          <tbody>
            {findings.map((f) => (
              <tr key={f.id}>
                <td>
                  <a href={`/dashboard/findings/${f.id}/write`}>{f.title}</a> ·
                  v{f.version}
                </td>
                <td>{f.engagement?.codeName}</td>
                <td>{f.severity}</td>
                <td>{f.author?.username ?? 'Unassigned'}</td>
                <td>{f.reviewer?.username ?? 'Unassigned'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
