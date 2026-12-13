import { chromium } from 'playwright';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const historyResponses = [];
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('response', async (res) => {
    const url = res.url();
    if (!url.includes('/api/stock/') || !url.includes('/history')) return;
    let body = null;
    try { body = await res.json(); } catch {}
    historyResponses.push({
      url: url.replace('http://127.0.0.1:8001', ''),
      status: res.status(),
      rows: Array.isArray(body?.data) ? body.data.length : null,
      source: body?.data_source ?? null,
      hasMore: body?.has_more ?? null,
      first: body?.data?.[0]?.date ?? null,
      last: body?.data?.[body.data.length - 1]?.date ?? null,
    });
  });

  const panLeft = async (count, label) => {
    for (let i = 0; i < count; i += 1) {
      await page.mouse.move(620, 430);
      await page.mouse.down();
      await page.mouse.move(1420, 430, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(450);
    }
    await page.waitForTimeout(3500);
    await page.screenshot({ path: `/tmp/opencode/gold-pan-${label}.png` });
  };

  await page.goto('http://localhost:5174/', { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(3000);

  // Intraday: 1m left-pan should page backwards too.
  await panLeft(10, '1m');

  // Daily: switch to 1D and page back past the biquote archive edge.
  await page.locator('button[title="Timeframe"]').click();
  await page.locator('button[title*="Switch to 1 day"]').click();
  await page.waitForTimeout(3500);
  await panLeft(16, '1d');

  console.log(JSON.stringify({ historyResponses, consoleErrors }, null, 2));
} finally {
  await browser.close();
}
