import 'dotenv/config';
import { test, expect } from '@playwright/test';
import { scanScreen } from './axeScan';
import { answerPortalApi } from './portalStub';
import { clickNavDestination, readNavDestinations, signIn } from './roleAccess';
import { resolveRoleAccounts, type RoleAccounts } from './roleAccounts';

// Every main screen, scanned with axe. Staff screens are read by an owner,
// because an owner is offered all of them.

// Fade-ins change measured contrast while they run.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

test('sign-in screens', async ({ page }, testInfo) => {
  for (const path of ['/login', '/platform/login', '/client/login']) {
    await page.goto(path);
    await expect(page.getByRole('button').first()).toBeVisible();
    await scanScreen(page, path, testInfo);
  }
});

test('patient portal screens', async ({ page }, testInfo) => {
  await answerPortalApi(page);
  for (const section of ['', '/appointments', '/requests', '/intake', '/insurance', '/payments', '/profile', '/preferences']) {
    await page.goto(`/client${section}`);
    await expect(page.getByRole('main')).toBeVisible();
    await scanScreen(page, `/client${section}`, testInfo);
  }
});

test.describe('staff screens', () => {
  let accounts: RoleAccounts;

  test.beforeAll(async () => {
    accounts = await resolveRoleAccounts(['OWNER']);
    if (!accounts.tenantId) return;
    // One patient, so the list and the record have something to show.
    const { fixtureDb: db } = await import('../../server/test/helpers/fixtureDb');
    const branch = await db.branch.findFirstOrThrow({ where: { tenantId: accounts.tenantId } });
    await db.patient.create({
      data: { tenantId: accounts.tenantId, branchId: branch.id, firstName: 'Avery', lastName: 'Sample', email: 'avery@a11y.test', phone: '+15555550100', lifecycleStage: 'ACTIVE' },
    });
  });

  test.afterAll(async () => {
    await accounts?.dispose();
  });

  test('every destination in the menu, and a patient record', async ({ page }, testInfo) => {
    test.setTimeout(10 * 60_000);
    await signIn(page, accounts.emails.OWNER, accounts.password);
    const main = page.getByRole('main', { name: 'Clinic workspace' });
    for (const href of new Set(await readNavDestinations(page))) {
      await clickNavDestination(page, href);
      await expect(page).toHaveURL(href);
      await expect(main).toBeVisible();
      await scanScreen(page, href, testInfo);
    }
    if (!accounts.tenantId) return;
    await clickNavDestination(page, '/patients');
    await page.getByText('Avery Sample').first().click();
    await expect(page).toHaveURL(/\/patients\/.+/);
    await scanScreen(page, '/patients/:id', testInfo);
  });
});
