/**
 * "Valmis" between deals: two humans finish a deal, one presses Ready and sees
 * who is still missing, the other presses it too — and the next deal starts at
 * once instead of after the 20-second pause.
 */
import { expect, test } from '@playwright/test';
import {
  addBots,
  createRoom,
  driveUntil,
  joinRoomViaHome,
  mobileContextOptions,
  newDriver,
  startMatch,
} from './helpers';

test.setTimeout(420_000);

test('the next deal starts once both players are ready', async ({ browser }) => {
  const ctxA = await browser.newContext(mobileContextOptions);
  const ctxB = await browser.newContext(mobileContextOptions);
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  try {
    const code = await createRoom(pageA, 'Anna');
    await joinRoomViaHome(pageB, code, 'Bert');
    await expect(pageA.getByText('Bert')).toBeVisible();
    await addBots(pageA, 2);
    await startMatch(pageA);

    const ready = (page: typeof pageA) => page.getByRole('button', { name: 'Ready', exact: true });
    await driveUntil(
      [newDriver(pageA), newDriver(pageB)],
      async () => (await ready(pageA).isVisible()) && (await ready(pageB).isVisible()),
      360_000,
      'deal results on both screens',
    );
    await ready(pageA).click();
    await expect(pageA.getByText('Still waiting for: Bert')).toBeVisible();
    await ready(pageB).click();
    // Well under the pause that would otherwise have to run out.
    await expect(pageA.locator('.overlay')).toHaveCount(0, { timeout: 4_000 });
    await expect(pageB.locator('.overlay')).toHaveCount(0, { timeout: 4_000 });
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
