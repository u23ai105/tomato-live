const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

module.exports = async function exercise(url, password) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    // No external services in regression tests, including base map imagery.
    await page.route('https://**/*', (r) => r.abort());
    const denied = await page.request.post(url + 'local-session', {
      headers: { 'X-Tomato-Demo': '1', Origin: 'https://other.invalid' },
    });
    assert.equal(denied.status(), 403);
    let latest;
    page.on('response', async (res) => {
      if (res.url().endsWith('/api/admin/ops') && res.ok()) latest = await res.json();
    });
    await page.goto(url);
    const click = (selector) => page.locator(selector).first().click();
    const wait = async (predicate, timeout = 25000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if (latest?.simulation.failed) throw new Error('Simulation failed');
        if (latest && predicate(latest)) return;
        await page.waitForTimeout(200);
      }
      throw new Error('Timed out waiting for ' + predicate);
    };
    async function finish() {
      await click('#run');
      await click('[data-scenario="finish"]');
      await wait((d) => !d.simulation.running && d.metrics.active === 0 && d.metrics.online === 0, 45000);
      assert.equal(latest.simulation.total, latest.simulation.completed);
      assert.equal(latest.metrics.queued, 0);
      assert.equal(latest.metrics.pending, 0);
      console.log(latest.simulation.scenario, latest.simulation.completed, 'delivered');
    }
    await wait((d) => d.riders.length === 14 && d.metrics.p95 !== null);
    const positions = new Map(latest.riders.map((r) => [r.id, r.lat]));
    await page.waitForSelector('.pin.blue');
    await click('#pause');
    assert.equal(await page.getAttribute('#pause', 'title'), 'Resume feed');
    await click('#pause');
    await click('#expand');
    await page.waitForSelector('.mapBox.large');
    await page.keyboard.press('Escape');
    await click('[data-tab="3"]');
    await page.getByText('Offer expires').waitFor();
    await click('[data-tab="2"]');
    await page.selectOption('#filter', 'On delivery');
    await click('#rows [data-rider]');
    await click('#panel [data-order]');
    await page.getByText('Remaining route').waitFor();
    // Optional documentation captures from synthetic fixtures before the login test.
    if (process.env.DEMO_SCREENSHOTS) {
      const viewport=page.viewportSize();
      await page.setViewportSize({width:1366,height:1280});
      await page.screenshot({ path: process.env.DEMO_SCREENSHOTS + '/order-demo.png' });
      await page.setViewportSize(viewport);
    }
    await click('[data-ask]');
    await click('[data-question]');
    await page.getByText('get_order_tracking').waitFor();
    assert.match(await page.innerText('#answer'), /Local/);
    await page.getByText('Why is it late?').click();
    await page.getByText('explain_order_delay').waitFor();
    await wait((d) => d.riders.some((r) => r.lat !== positions.get(r.id)));
    await click('[data-tab="1"]');
    const id = latest.orders[0].id;
    await page.fill('#find', id);
    assert.equal(await page.locator('#rows [data-order]').count(), 1);
    await click('#rows tr');
    await page.getByText('Order timeline · IST').waitFor();
    await click('#close');
    if (process.env.DEMO_SCREENSHOTS) {
      await page.fill('#find', '');
      await page.locator('#find').blur();
      await page.screenshot({ path: process.env.DEMO_SCREENSHOTS + '/orders.png', fullPage:true });
    }
    await click('[data-tab="0"]');
    await page.setViewportSize({ width: 390, height: 855 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await wait((d) => d.simulation.demo_orders.length === 20);
    await finish();
    for (const scenario of ['batch', 'surge']) {
      await click('#run');
      await click('[data-scenario="' + scenario + '"]');
      await wait((d) => d.simulation.scenario === scenario && d.riders.some((r) => r.active === 2));
      const orders = latest.orders.filter((o) => latest.simulation.demo_orders.includes(o.id));
      if (scenario === 'batch') {
        assert.equal(orders.length, 2);
        assert.equal(orders[0].rider_id, orders[1].rider_id);
        assert.ok(latest.metrics.batches > 0);
      } else {
        assert.ok(orders.some((o) => o.decision?.reason === 'SURGE' && o.decision.radius === 5000));
      }
      await finish();
    }
    assert.equal(latest.metrics.delivered, 30);
    await click('#logout');
    await page.waitForSelector('#login');
    await page.fill('[name="login"]', 'operator');
    await page.fill('[name="password"]', password);
    await click('#access button');
    await page.waitForSelector('#run');
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.deepEqual(errors, []);
    console.log('Dashboard browser checks passed');
  } finally {
    await browser.close();
  }
};
