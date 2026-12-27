/**
 * The table must stay playable on small and sideways phones: the bidding
 * buttons are visible without scrolling, and nothing floats over a seat.
 */
import { expect, test } from '@playwright/test';
import { gotoEnglish } from './helpers';

const PHONES = [
  { name: 'small portrait', width: 360, height: 640 },
  { name: 'landscape', width: 844, height: 390 },
  { name: 'small landscape', width: 667, height: 375 },
];

for (const { name, width, height } of PHONES) {
  test(`table fits a ${name} phone`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await gotoEnglish(page);
    await page.getByRole('button', { name: 'Play against bots' }).click();

    // The bots answer first when they sit before us; then it is our bid.
    const pass = page.locator('.tsheet').getByRole('button', { name: 'Pass', exact: true });
    await expect(pass).toBeInViewport({ ratio: 1, timeout: 30_000 });
    await expect(page.locator('.tsheet').getByRole('button', { name: /^Bid \d+$/ })).toBeInViewport(
      { ratio: 1 },
    );
    const scrolls = await page
      .locator('.tsheet')
      .evaluate((el) => el.scrollHeight > el.clientHeight + 1);
    expect(scrolls).toBe(false);

    const box = async (selector: string) => {
      const b = await page.locator(selector).first().boundingBox();
      if (b === null) throw new Error(`${selector} is not on screen`);
      return b;
    };
    const emote = await box('.emotebar__toggle');
    for (const seat of ['.opp--left', '.opp--top', '.opp--right']) {
      const s = await box(seat);
      const overlaps =
        emote.x < s.x + s.width &&
        s.x < emote.x + emote.width &&
        emote.y < s.y + s.height &&
        s.y < emote.y + emote.height;
      expect(overlaps, `reaction button over ${seat}`).toBe(false);
    }
  });
}
