import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// axe checks against WCAG 2.2 A and AA. axe-baseline.json lists the rules each
// screen already broke when the scan was added; a rule not listed for a screen
// fails the run. It works by rule, so another broken element under an already
// listed rule passes until that rule is fixed and dropped from the list.
//
//   UPDATE_AXE_BASELINE=1 npm run test:e2e -- accessibility-scan
//     rewrites the lists after fixes.
//   A11Y_SCREENSHOTS=<dir> also saves a full-page picture of every screen.

const BASELINE = join('tests', 'e2e', 'axe-baseline.json');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

type Baseline = Record<string, string[]>;

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline;
}

export async function scanScreen(page: Page, screen: string, testInfo: TestInfo) {
  await expect(page.locator('[class*="skeleton"]')).toHaveCount(0);
  await page.waitForLoadState('networkidle');

  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const key = `${testInfo.project.name} ${screen}`;

  const shots = process.env.A11Y_SCREENSHOTS;
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, `${key.replace(/[^a-z0-9]+/gi, '-')}.png`), fullPage: true });
  }

  if (process.env.UPDATE_AXE_BASELINE) {
    const baseline = readBaseline();
    delete baseline[key];
    if (violations.length) baseline[key] = violations.map(v => v.id).sort();
    const sorted = Object.fromEntries(Object.entries(baseline).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
    return;
  }

  const known = new Set(readBaseline()[key] ?? []);
  const added = violations
    .filter(v => !known.has(v.id))
    .map(v => ({ rule: v.id, help: v.helpUrl, elements: v.nodes.map(n => `${n.target.join(' ')}: ${n.any[0]?.message ?? n.failureSummary}`) }));
  // Soft, so one run reports every screen that got worse.
  expect.soft(added, `new accessibility violations at ${key}`).toEqual([]);
}
