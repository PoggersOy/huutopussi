/**
 * Pausing a solo-vs-bots match: leave from the table, lose the whole tab (and
 * with it the per-tab session token), then continue from Home with the very
 * same hand and score. Stopping it instead leaves nothing to resume.
 */
import { expect, test } from '@playwright/test';
import { gotoEnglish, ownHand, ownScore } from './helpers';

test.setTimeout(90_000);

test('a solo match can be continued from Home after the tab is gone', async ({ page, context }) => {
  await gotoEnglish(page);
  await page.getByRole('button', { name: 'Play against bots' }).click();
  // Our own turn: the bots have moved and nothing changes until we act.
  await expect(page.locator('.ttop__me')).toBeVisible({ timeout: 60_000 });
  const hand = await ownHand(page);
  const score = await ownScore(page);
  expect(hand.length).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Leave game' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue later' }).click();
  await expect(page.getByRole('button', { name: 'Continue game' })).toBeVisible();
  await page.close();

  const fresh = await context.newPage();
  await gotoEnglish(fresh);
  await fresh.getByRole('button', { name: 'Continue game' }).click();
  await expect(fresh.locator('.ttop__me')).toBeVisible({ timeout: 20_000 });
  expect(await ownHand(fresh)).toEqual(hand);
  expect(await ownScore(fresh)).toEqual(score);

  await fresh.getByRole('button', { name: 'Leave game' }).click();
  await fresh.getByRole('dialog').getByRole('button', { name: 'Stop game' }).click();
  await expect(fresh.getByRole('heading', { name: 'How do you want to play?' })).toBeVisible();
  await fresh.reload();
  await expect(fresh.getByRole('heading', { name: 'How do you want to play?' })).toBeVisible();
  await expect(fresh.getByRole('button', { name: 'Continue game' })).toHaveCount(0);
});
