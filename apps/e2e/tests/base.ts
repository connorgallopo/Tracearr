import { randomInt } from 'node:crypto';
import { test as base } from '@playwright/test';

/**
 * Every test is its own client to the server's per-IP rate limit. From one address the suite
 * spends the whole minute's budget, and whichever test comes next gets 429s. The server reads
 * the header because playwright.config.ts sets TRUST_PROXY.
 */
export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright only accepts a destructured first argument
  extraHTTPHeaders: async ({}, use) => {
    const address = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
    await use({ 'x-forwarded-for': address });
  },
});
