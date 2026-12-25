/**
 * Plots and trajectories against data that does not show its shape at once.
 *
 * - A field whose first sample is NaN (battery charge before the first reading,
 *   an unset setpoint) must still get a series.
 * - A trajectory that streams in over many batches must end up framed on all of
 *   it, not on the first batch, and stay framed when the panel is resized.
 */

import { test, expect, type Page, type ConsoleMessage } from '@playwright/test';
import { writeSyntheticMcap } from '../fixtures/synth';

function watchForErrors(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m: ConsoleMessage) => {
    if (m.type() === 'error' && !/favicon|source ?map|GL Driver/i.test(m.text())) {
      problems.push(`console.error: ${m.text()}`);
    }
  });
  return problems;
}

async function open(page: Page, buffer: Uint8Array, topic: string, button: RegExp) {
  await page.goto('/');
  await page
    .locator('[data-testid="file-input"]')
    .setInputFiles({ name: 'run.mcap', mimeType: 'application/octet-stream', buffer: Buffer.from(buffer) });
  const row = page.locator('.topic-row', { hasText: topic }).first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.hover();
  await row.getByRole('button', { name: button }).click();
}

test('a field that starts as NaN is plotted once it has values', async ({ page }) => {
  const problems = watchForErrors(page);
  const messages = Array.from({ length: 40 }, (_, i) => ({
    logTime: BigInt(i + 1) * 100_000_000n,
    value: { x: i, y: i < 5 ? NaN : 0.5 + i / 100, z: NaN },
  }));
  const bag = await writeSyntheticMcap([{ topic: '/setpoint', type: 'geometry_msgs/msg/Vector3', messages }]);
  await open(page, bag, '/setpoint', /Open time-series plot/);

  await expect(page.getByRole('button', { name: 'x', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'y', exact: true })).toBeVisible();
  // Never finite, so there is nothing to draw and no chip for it.
  await expect(page.getByRole('button', { name: 'z', exact: true })).toHaveCount(0);
  const y = page.locator('table.sr-only tr', { has: page.locator('td:first-child', { hasText: /^y$/ }) });
  await expect(y).toContainText('0.55');
  await expect(y).toContainText('0.89');

  // The "+ series" picker reads one message, where y is still NaN; it must offer y anyway.
  await page.getByRole('button', { name: '+ series' }).click();
  await page.getByLabel('Topic', { exact: true }).fill('/setpoint');
  await expect(page.getByLabel('Field', { exact: true }).locator('option', { hasText: /^y$/ })).toHaveCount(1);
  expect(problems).toEqual([]);
});

/** Is the red end-of-path marker drawn anywhere on the trajectory canvas? */
const endMarkerVisible = (page: Page) =>
  page.locator('canvas.cursor-grab').evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const { data } = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 244 && data[i + 1] === 63 && data[i + 2] === 94 && data[i + 3] === 255) return true;
    }
    return false;
  });

test('a streamed trajectory is framed whole, and stays framed on resize until you zoom', async ({ page }) => {
  const problems = watchForErrors(page);
  // 20,000 points on a 1 km line: the first streamed batch covers only a sliver.
  const messages = Array.from({ length: 20_000 }, (_, i) => ({
    logTime: BigInt(i + 1) * 10_000_000n,
    value: { header: { stamp: { sec: 0, nanosec: 0 }, frame_id: 'map' }, point: { x: i / 20, y: 0, z: 0 } },
  }));
  const bag = await writeSyntheticMcap([{ topic: '/track', type: 'geometry_msgs/msg/PointStamped', messages }]);
  await open(page, bag, '/track', /Open 2D trajectory/);
  await expect(page.getByText('20,000 samples')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => endMarkerVisible(page)).toBe(true);

  await page.setViewportSize({ width: 900, height: 700 });
  await expect.poll(() => endMarkerVisible(page)).toBe(true);

  // Zooming in on the start is the user's own view, so a resize must not undo it.
  const canvas = page.locator('canvas.cursor-grab');
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -600);
  await expect.poll(() => endMarkerVisible(page)).toBe(false);
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.waitForTimeout(300);
  expect(await endMarkerVisible(page)).toBe(false);

  await page.getByRole('button', { name: 'Fit', exact: true }).click();
  await expect.poll(() => endMarkerVisible(page)).toBe(true);
  expect(problems).toEqual([]);
});
