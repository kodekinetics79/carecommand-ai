import { expect, test, type Page, type Route } from '@playwright/test';

// The patient portal at phone width. The API is answered here, so this measures
// layout only and needs no seeded clinic.
test.use({ viewport: { width: 375, height: 740 } });

const CLINIC = 'Bright Smile Dental and Orthodontics';
const ME = { displayName: 'Priyadarshini Venkataraman', email: 'pat@example.test', clinicName: CLINIC, clinicSlug: 'bright-smile', csrfToken: 'x' };
const DASHBOARD = {
  displayName: ME.displayName,
  clinicName: CLINIC,
  branchName: 'Downtown',
  clinicTimezone: 'UTC',
  cards: {
    nextAppointment: { state: 'scheduled', service: 'Comprehensive cleaning and periodontal assessment', startsAt: '2030-01-07T10:00:00.000Z' },
    appointmentRequests: { state: 'completed' },
    intake: { state: 'completed' },
    insurance: { state: 'action_required' },
    payment: { state: 'completed' },
    estimate: { state: 'unavailable' },
  },
  allowedActions: ['request_appointment', 'continue_intake', 'update_insurance', 'view_payments'],
  deepLinkTargets: { appointments: '/client/appointments', requests: '/client/requests', intake: '/client/intake', insurance: '/client/insurance', payments: '/client/payments', profile: '/client/profile', preferences: '/client/preferences' },
};

async function answerPortalApi(page: Page) {
  await page.route('**/v1/portal/**', async (route: Route) => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': request.headers().origin ?? new URL(page.url()).origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type, authorization, x-csrf-token',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = new URL(request.url()).pathname;
    const body = path.endsWith('/auth/me') ? ME
      : path.endsWith('/dashboard') ? DASHBOARD
      : path.endsWith('/profile') ? { firstName: 'Priyadarshini', lastName: 'Venkataraman', email: ME.email, phone: '' }
      : [];
    return route.fulfill({ status: 200, headers, json: body });
  });
}

/** Anything a patient cannot read or reach: past the screen edge, or cut off with an ellipsis. */
async function cutOff(page: Page) {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#root *:not(nav, nav *)')]
    .filter(el => {
      const box = el.getBoundingClientRect();
      if (!box.width) return false;
      const truncated = getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1;
      return truncated || box.right > window.innerWidth + 1 || box.left < -1;
    })
    .map(el => el.textContent?.trim().slice(0, 60))
    // The clinic's name in the header may shorten on a narrow screen.
    .filter(text => text !== 'Bright Smile Dental and Orthodontics'));
}

async function smallTargets(page: Page, selector: string) {
  return page.locator(selector).evaluateAll(els => els
    .map(el => ({ name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(), box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0 && (box.height < 44 || box.width < 44))
    .map(({ name, box }) => `${name} ${Math.round(box.width)}x${Math.round(box.height)}`));
}

test.beforeEach(async ({ page }) => { await answerPortalApi(page); });

test('nothing on the home screen is cut off', async ({ page }) => {
  await page.goto('/client');
  await expect(page.getByText('Next appointment')).toBeVisible();
  expect(await cutOff(page)).toEqual([]);
});

test('menu buttons are big enough to tap', async ({ page }) => {
  await page.goto('/client');
  await expect(page.getByText('Next appointment')).toBeVisible();
  expect(await smallTargets(page, 'header button, nav a, main a')).toEqual([]);

  await page.getByRole('link', { name: 'Profile' }).click();
  await expect(page.getByRole('button', { name: 'Go back to the previous screen' })).toBeVisible();
  expect(await smallTargets(page, 'header button')).toEqual([]);
});
