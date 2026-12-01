import { test, expect } from '@playwright/test';

async function finishFirstRunSetup(page: import('@playwright/test').Page) {
  await page.goto('/');
  // Each test gets a fresh browser context; wait for the first-run wizard instead of silently skipping it.
  const roadmapBox = page.getByRole('textbox', { name: 'Paste your roadmap' });
  await expect(roadmapBox).toBeVisible();
  await roadmapBox.fill('# Test roadmap\n## Foundations\n### Variables\n### Functions\n## Practice\n### Small exercise');
  await page.getByRole('button', { name: 'Next: routine' }).click();
  await page.getByRole('button', { name: 'Next: review' }).click();
  await page.getByRole('button', { name: 'Save setup & open Today' }).click();
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
}

async function analyzeRoadmapEditor(page: import('@playwright/test').Page) {
  const editor = page.locator('article').filter({
    has: page.getByRole('textbox', { name: 'Roadmap source text' }),
  });
  await expect(editor).toHaveCount(1);
  await editor.getByRole('button', { name: 'Analyze roadmap', exact: true }).click();
}

test.describe('My Adaptive Routine critical flow', () => {
  test('roadmap -> plan -> explicit completion survives reload', async ({ page }) => {
    await finishFirstRunSetup(page);
    await page.goto('/roadmap');
    await page.getByRole('button', { name: 'Load example', exact: true }).click();
    await analyzeRoadmapEditor(page);
    await expect(page.getByText('Generated tasks')).toBeVisible();
    await page.getByRole('button', { name: /Approve & use/ }).click();
    await expect(page.getByText(/Saved .* tasks\./)).toBeVisible();

    await page.goto('/planner');
    await page.getByRole('button', { name: 'Generate today' }).click();
    await expect(page.locator('.notice-bar')).toHaveText(/^[1-9]\d* daily instances generated in/);
    await expect(page.locator('.timeline .timeline-item').first()).toBeVisible();
    await page.goto('/today');
    const complete = page.getByRole('button', { name: 'Complete' }).first();
    await expect(complete).toBeVisible();
    await complete.click();
    await expect(page.getByText('completed', { exact: true }).first()).toBeVisible();

    await page.reload();
    await expect(page.getByText('completed', { exact: true }).first()).toBeVisible();
  });

  test('curriculum changes are visible before the next approval', async ({ page }) => {
    await finishFirstRunSetup(page);
    await page.goto('/roadmap');
    await page.getByRole('button', { name: 'Load example', exact: true }).click();
    await analyzeRoadmapEditor(page);
    await page.getByRole('button', { name: /Approve & use/ }).click();
    await expect(page.getByText(/Saved .* tasks\./)).toBeVisible();

    const editor = page.getByRole('textbox', { name: 'Roadmap source text' });
    await editor.fill(`${await editor.inputValue()}\n    - Model deployment`);
    await analyzeRoadmapEditor(page);
    await expect(page.getByRole('heading', { name: /^Changes since v\d+$/ })).toBeVisible();
    await expect(page.getByText(/change\(s\)/)).toBeVisible();
  });
});
