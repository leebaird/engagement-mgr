import { test, expect } from '@playwright/test';
import * as argon2 from 'argon2';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  actionFields,
  authenticate,
  browserTestUploadsPath,
  createTestDatabase,
} from './support';

const db = createTestDatabase();
const loginPassword = 'Browser-login-test-42!';
let author: { id: string; username: string; role: 'User'; lastPasswordChange: Date },
  admin: { id: string; username: string; role: 'Admin'; lastPasswordChange: Date };
let engagementId: string,
  clientId: string,
  findingId: string,
  templateId: string;

test.describe.serial('authoring and reporting', () => {
  test.beforeAll(async () => {
    author = (await db.orm.public.User.create({
      username: `author-${crypto.randomUUID()}`,
      passwordHash: 'unused-test-only',
      role: 'User',
    })) as typeof author;
    admin = (await db.orm.public.User.create({
      username: `reviewer-${crypto.randomUUID()}`,
      passwordHash: await argon2.hash(loginPassword),
      role: 'Admin',
    })) as typeof admin;
    const client = await db.orm.public.Client.create({
      company: 'Browser test client',
    });
    clientId = client.id;
    const engagement = await db.orm.public.Engagement.create({
      clientId,
      codeName: `Browser fixture ${crypto.randomUUID()}`,
      targets: 'example.test',
      exclusions: 'Other systems',
    });
    engagementId = engagement.id;
    const finding = await db.orm.public.Finding.create({
      engagementId,
      title: 'Browser finding',
      severity: 'High',
      background: 'Background',
      remediation: 'Apply fix',
      authorId: author.id,
      reviewerId: admin.id,
      engagementContext: (context) =>
        context.create({
          engagementId,
          observation: 'Reproduction steps',
          affectedHosts: 'example.test',
        }),
    });
    findingId = finding.id;
  });
  test.afterAll(async () => {
    if (engagementId) {
      const findings = await db.orm.public.Finding.where({ engagementId })
        .select('id')
        .all();
      const screenshots = await db.orm.public.Screenshot.where((s) =>
        s.findingId.in(findings.map((f) => f.id))
      ).all();
      await db.orm.public.Screenshot.where((s) =>
        s.id.in(screenshots.map((screenshot) => screenshot.id))
      ).deleteAll();
      await db.orm.public.Finding.where({ engagementId }).deleteAll();
      await db.orm.public.Engagement.where({ id: engagementId }).deleteAll();
      for (const screenshot of screenshots)
        await unlink(join(browserTestUploadsPath, screenshot.filePath)).catch(
          () => {}
        );
    }
    if (templateId)
      await db.orm.public.FindingTemplate.where({ id: templateId }).deleteAll();
    if (clientId) await db.orm.public.Client.where({ id: clientId }).deleteAll();
    if (author && admin)
      await db.orm.public.User.where((user) =>
        user.id.in([author.id, admin.id])
      ).deleteAll();
    await db.close();
  });
  test('unauthenticated users cannot open confidential screens or PDFs', async ({
    page,
    request,
  }) => {
    await page.goto(`/dashboard/findings/${findingId}/write`);
    await expect(page).toHaveURL(/\/login/);
    const response = await request.get(
      `/api/reports/${engagementId}?preview=1`,
      { maxRedirects: 0 }
    );
    expect([307, 401]).toContain(response.status());
    expect(response.headers()['content-type']).not.toContain('application/pdf');
  });
  test('login succeeds and logout revokes a copied session token', async ({
    page,
    context,
    browser,
  }) => {
    await page.goto('/login');
    await page.getByLabel('Username').fill(admin.username);
    await page.getByLabel('Password').fill(loginPassword);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    const copiedSession = (await context.cookies()).find(
      (cookie) => cookie.name === 'session'
    );
    expect(copiedSession).toBeDefined();

    await page.getByRole('button', { name: 'Sign Out' }).click();
    await expect(page).toHaveURL(/\/login$/);

    const replayContext = await browser.newContext({
      baseURL: 'http://127.0.0.1:3317',
    });
    await replayContext.addCookies([copiedSession!]);
    const replayPage = await replayContext.newPage();
    await replayPage.goto('/dashboard');
    await expect(replayPage).toHaveURL(/\/login$/);
    await replayContext.close();
  });
  test('drafts, concurrent edits, evidence, independent review and immutable PDF issuance', async ({
    page,
    context,
    browser,
  }, testInfo) => {
    await authenticate(db, context, author);
    const writingUrl = `/dashboard/findings/${findingId}/write`;
    await page.goto(writingUrl);
    await page.getByRole('button', { name: 'Show Preview' }).click();
    await expect(
      page.getByRole('button', { name: 'Hide Preview' })
    ).toBeVisible();
    await page
      .locator('textarea[name=observation]')
      .fill('1. Send request\n2. Observe **the result**');
    await expect(page.locator('textarea[name=observation]')).toHaveValue(
      '1. Send request\n2. Observe **the result**'
    );
    await page.getByRole('button', { name: 'Save Private Draft' }).click();
    await expect(page.getByRole('status')).toContainText('Private draft saved');
    const reviewerContext = await browser.newContext({
      baseURL: 'http://127.0.0.1:3317',
    });
    await authenticate(db, reviewerContext, admin);
    const reviewer = await reviewerContext.newPage();
    await reviewer.goto(writingUrl);
    await expect(
      reviewer.getByText('A private draft is available')
    ).toHaveCount(0);
    const otherTab = await context.newPage();
    await otherTab.goto(writingUrl);
    await page
      .getByRole('button', { name: 'Save Finding', exact: true })
      .click();
    await expect(page).toHaveURL(/saved=\d+/);
    await otherTab.locator('input[name=title]').fill('Stale overwrite attempt');
    await otherTab
      .getByRole('button', { name: 'Save Finding', exact: true })
      .click();
    await expect(
      otherTab.locator('.writing-form').getByRole('alert')
    ).toContainText('This finding changed');
    await expect(otherTab.locator('input[name=title]')).toHaveValue(
      'Stale overwrite attempt'
    );
    expect(
      (await db.orm.public.Finding.where({ id: findingId }).firstOrThrow()).title
    ).toBe('Browser finding');
    await otherTab.close();
    // Generate a well-formed fixture with the same image decoder used in production.
    const sharp = (await import('sharp')).default;
    const evidence = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    await page
      .locator('textarea[name=background]')
      .fill('Writing continues during evidence upload');
    await page.locator('input[name=screenshot]').setInputFiles([
      { name: 'proof.png', mimeType: 'image/png', buffer: evidence },
      { name: 'proof2.png', mimeType: 'image/png', buffer: evidence },
    ]);
    await page.locator('input[name=description]').fill('Proof of result');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await expect(page.getByText('Screenshot uploaded.')).toBeVisible();
    await expect(page.locator('.evidence-card')).toHaveCount(2);
    await expect(page.locator('textarea[name=background]')).toHaveValue(
      'Writing continues during evidence upload'
    );
    await page.getByRole('button', { name: 'Save Private Draft' }).click();
    await expect(
      page.locator('.writing-form').getByRole('status')
    ).toContainText('Private draft saved');
    await page
      .getByRole('button', { name: 'Save Finding', exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await db.orm.public.Finding.where({ id: findingId }).firstOrThrow())
            .background
      )
      .toBe('Writing continues during evidence upload');
    await expect(page).toHaveURL(/saved=4/);
    await expect(page.getByText(/Revision 4 · Draft/)).toBeVisible();
    await page.getByRole('button', { name: 'Send for Review' }).click();
    await expect(page.getByText(/Revision .* · Ready/)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Approve Revision' })
    ).toHaveCount(0);
    await reviewer.reload();
    const reviewFields = await actionFields(
      reviewer,
      writingUrl,
      'Approve Revision'
    );
    reviewFields.status = 'Approved';
    await context.request.post(writingUrl, { multipart: reviewFields });
    expect(
      (await db.orm.public.Finding.where({ id: findingId }).firstOrThrow())
        .reviewStatus
    ).toBe('Ready');
    await reviewer.getByRole('button', { name: 'Approve Revision' }).click();
    await expect(reviewer.getByText(/Revision .* · Approved/)).toBeVisible();
    await reviewer.screenshot({
      path: testInfo.outputPath('writing.png'),
      fullPage: true,
    });
    await reviewer.goto(`/dashboard/reports?engagement=${engagementId}`);
    await reviewer
      .locator('textarea[name=executiveSummary]')
      .fill('Executive summary for the test engagement.');
    await reviewer
      .getByRole('button', { name: 'Save Report Settings' })
      .click();
    await expect(reviewer.getByText('Report settings saved.')).toBeVisible();
    const preview = await reviewerContext.request.get(
      `/api/reports/${engagementId}?preview=1`
    );
    expect(preview.status()).toBe(200);
    expect(preview.headers()['cache-control']).toBe('private, no-store');
    expect((await preview.body()).subarray(0, 5).toString()).toBe('%PDF-');
    const fields = await actionFields(
      reviewer,
      `/dashboard/reports?engagement=${engagementId}`,
      'Issue Approved PDF'
    );
    fields.confirm = 'on';
    await context.request.post('/dashboard/reports', { multipart: fields });
    expect((
        await db.orm.public.IssuedReport.where({ engagementId }).aggregate(
          (a) => ({ count: a.count() })
        )
      ).count).toBe(0);
    const crossOrigin = await reviewerContext.request.post(
      '/dashboard/reports',
      { multipart: fields, headers: { Origin: 'https://untrusted.example' } }
    );
    expect(crossOrigin.status()).toBeGreaterThanOrEqual(400);
    expect((
        await db.orm.public.IssuedReport.where({ engagementId }).aggregate(
          (a) => ({ count: a.count() })
        )
      ).count).toBe(0);
    await reviewer.locator('input[name=confirm]').check();
    await reviewer.getByRole('button', { name: 'Issue Approved PDF' }).click();
    await expect(
      reviewer.getByText('The approved PDF has been issued')
    ).toBeVisible();
    const issued = await db.orm.public.IssuedReport.where({
      engagementId,
    }).firstOrThrow();
    const download = await reviewerContext.request.get(
      `/api/reports/${issued.id}`
    );
    expect(download.status()).toBe(200);
    expect(await download.body()).toEqual(Buffer.from(issued.pdf));
    await writeFile(testInfo.outputPath('issued.pdf'), await download.body());
    await db.orm.public.IssuedReport.where({ id: issued.id }).updateFirst({
      sha256: '00'.repeat(32),
    });
    expect(
      (await reviewerContext.request.get(`/api/reports/${issued.id}`)).status()
    ).toBe(409);
    await db.orm.public.IssuedReport.where({ id: issued.id }).updateFirst({
      sha256: issued.sha256,
    });
    await db.orm.public.User.where({ id: admin.id }).updateFirst({ role: 'User' });
    await reviewerContext.request.post('/dashboard/reports', {
      multipart: fields,
    });
    expect((
        await db.orm.public.IssuedReport.where({ engagementId }).aggregate(
          (a) => ({ count: a.count() })
        )
      ).count).toBe(1);
    await db.orm.public.User.where({ id: admin.id }).updateFirst({ role: 'Admin' });
    await page.goto(writingUrl);
    await page
      .locator('textarea[name=background]')
      .fill('Changed after issuance');
    await page
      .getByRole('button', { name: 'Save Finding', exact: true })
      .click();
    await expect(page).toHaveURL(/saved=\d+/);
    expect(
      (await db.orm.public.Finding.where({ id: findingId }).firstOrThrow())
        .reviewStatus
    ).toBe('Draft');
    expect(
      Buffer.from(
        (await db.orm.public.IssuedReport.where({ id: issued.id }).firstOrThrow())
          .pdf
      )
    ).toEqual(await download.body());
    await reviewerContext.close();
  });
  test('approved templates and selective imports work through plain forms', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      baseURL: 'http://127.0.0.1:3317',
      javaScriptEnabled: false,
    });
    await authenticate(db, context, admin);
    const page = await context.newPage();
    await page.goto('/dashboard/templates?create=1');
    const title = `Reusable fixture ${crypto.randomUUID()}`;
    await page.locator('textarea[name=title]').fill(title);
    await page.locator('textarea[name=background]').fill('Reusable background');
    await page
      .locator('textarea[name=remediation]')
      .fill('Reusable remediation');
    await page
      .locator('.modal-panel select[name=severity]')
      .selectOption('High');
    await page.locator('input[name=approved]').check();
    await page.getByRole('button', { name: 'Save Template' }).click();
    await expect(page).toHaveURL(/\/dashboard\/templates$/);
    await expect(
      page.getByRole('cell', { name: title, exact: true })
    ).toBeVisible();
    templateId = (
      await db.orm.public.FindingTemplate.where({ title }).firstOrThrow()
    ).id;
    await page
      .getByRole('row', { name: title })
      .getByRole('link', { name: 'View details' })
      .click();
    await expect(page).toHaveURL(new RegExp(`[?&]detail=${templateId}(?:&|$)`));
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await page.locator('select[name=engagementId]').selectOption(engagementId);
    await page
      .getByRole('button', { name: 'Create Finding from Template' })
      .click();
    await expect(page).toHaveURL(/\/write/);
    await expect(page.locator('textarea[name=observation]')).toHaveValue('');
    await expect(page.locator('textarea[name=affectedHosts]')).toHaveValue('');
    await context.close();
    const importContext = await browser.newContext({
      baseURL: 'http://127.0.0.1:3317',
    });
    await authenticate(db, importContext, author);
    const imports = await importContext.newPage();
    for (let attempt = 0; attempt < 2; attempt++) {
      await imports.goto(`/dashboard/imports?engagement=${engagementId}`);
      await imports.locator('select[name=format]').selectOption('Nuclei');
      const input = JSON.stringify({
        'template-id': 'browser-test',
        info: { name: 'Imported fixture', severity: 'high' },
        'matched-at': 'https://example.test',
      });
      await imports.locator('input[name=file]').setInputFiles({
        name: 'scan.jsonl',
        mimeType: 'application/json',
        buffer: Buffer.from(input),
      });
      await imports.getByRole('button', { name: 'Preview Import' }).click();
      await expect(
        imports.getByRole('heading', { name: 'Preview 1 findings' })
      ).toBeVisible();
      await imports.locator('input[name=selected]').check();
      await imports
        .getByRole('button', { name: 'Import Selected Findings' })
        .click();
      await expect(imports.getByRole('status')).toContainText(
        `Imported ${attempt === 0 ? 1 : 0} new findings`
      );
    }
    expect(
      (
        await db.orm.public.Finding.where({
          engagementId,
          title: 'Imported fixture',
          reviewStatus: 'Draft',
        }).aggregate((a) => ({ count: a.count() }))
      ).count
    ).toBe(1);
    await importContext.close();
  });
});
