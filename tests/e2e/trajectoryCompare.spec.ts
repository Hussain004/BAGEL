/**
 * Comparing two trajectories. The maths is checked against evo in the unit
 * tests; this covers the wiring: picking a topic, the alignment modes, the
 * readout, the second path on the canvas, and the TUM download.
 */

import { readFileSync } from 'node:fs';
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

/** A pose stamped at `s` seconds and logged `delay` seconds later. */
function pose(s: number, x: number, y: number, delay: number) {
  const ns = BigInt(Math.round(s * 1e6)) * 1000n + 1_000_000_000n;
  return {
    logTime: ns + BigInt(Math.round(delay * 1e9)),
    value: {
      header: { stamp: { sec: Number(ns / 1_000_000_000n), nanosec: Number(ns % 1_000_000_000n) }, frame_id: 'map' },
      pose: { position: { x, y, z: 0.5 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
    },
  };
}

/** Ground truth at 10 Hz, and the same path at 50 Hz turned 90 degrees, shifted, and logged 0.4 s late. */
async function slamBag(): Promise<Buffer> {
  const at = (s: number) => [6 * Math.sin(s / 3), 4 * Math.sin(s / 1.5)] as const;
  const truth = Array.from({ length: 200 }, (_, i) => pose(i / 10, ...at(i / 10), 0));
  const slam = Array.from({ length: 1000 }, (_, i) => {
    const [x, y] = at(i / 50);
    return pose(i / 50, -y + 20, x + 5, 0.4);
  });
  const far = Array.from({ length: 20 }, (_, i) => pose(5000 + i, i, 0, 0));
  return Buffer.from(
    await writeSyntheticMcap([
      { topic: '/ground_truth', type: 'geometry_msgs/msg/PoseStamped', messages: truth },
      { topic: '/slam/pose', type: 'geometry_msgs/msg/PoseStamped', messages: slam },
      { topic: '/later', type: 'geometry_msgs/msg/PoseStamped', messages: far },
    ]),
  );
}

test('compare a path with another, change the alignment, and export it', async ({ page }) => {
  const problems = watchForErrors(page);
  await page.goto('/');
  await page
    .locator('[data-testid="file-input"]')
    .setInputFiles({ name: 'slam.mcap', mimeType: 'application/octet-stream', buffer: await slamBag() });
  const row = page.locator('.topic-row', { hasText: '/ground_truth' }).first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.hover();
  await row.getByRole('button', { name: /Open 2D trajectory/ }).click();

  const pick = page.getByLabel('compare with');
  await expect(pick.locator('option')).toHaveText(['nothing', '/later', '/slam/pose']);
  await pick.selectOption({ label: '/slam/pose' });

  // Same path once turned back, and the late logging does not count because the stamps are used.
  const result = page.getByRole('status').filter({ hasText: /ATE|overlap/ });
  await expect(result).toContainText('ATE 0.0 cm rmse');
  await expect(result).toContainText('200 poses by header stamps');
  await expect(result).toContainText(/here 0\.0 cm/);
  await page.getByLabel('align').selectOption('none');
  await expect(result).toContainText(/ATE 2\d\.\d\d m rmse/);
  // The compared path is on the canvas, in its own colour.
  const purple = () =>
    page.locator('canvas.cursor-grab').evaluate((el) => {
      const c = el as HTMLCanvasElement;
      const { data } = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
      let n = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] === 168 && data[i + 1] === 85 && data[i + 2] === 247) n++;
      return n;
    });
  await expect.poll(purple).toBeGreaterThan(50);

  await pick.selectOption({ label: '/later' });
  await expect(result).toContainText('never overlap in time');
  await pick.selectOption({ label: 'nothing' });
  await expect(result).toHaveCount(0);
  await expect.poll(purple).toBe(0);

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'export tum' }).click()]);
  expect(download.suggestedFilename()).toBe('slam__ground_truth.tum');
  const lines = readFileSync((await download.path())!, 'utf8').trim().split('\n');
  expect(lines).toHaveLength(200);
  expect(lines[1]).toMatch(/^1\.100000000 0\.\d+ 0\.\d+ 0\.5 0 0 0 1$/);
  expect(problems).toEqual([]);
});
