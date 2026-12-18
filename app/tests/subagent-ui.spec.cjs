// Run with node tests/subagent-ui.spec.cjs. No server, token or model required.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

test('sub-agent form submits once, recovers on error, and keeps newer edits', async t => {
  const browser = await chromium.launch({
    channel: existsSync(chromium.executablePath()) ? 'chromium' : 'chrome',
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!['index.html', 'app.js', 'i18n.js', 'style.css', 'logo.svg'].includes(file)) return route.abort();
    return route.fulfill({ path: path.join(__dirname, '../public', file) });
  });
  await page.addInitScript(() => {
    window.prompt = () => ''; // Skip unrelated startup requests.
    window.posts = [];
    window.fetch = (url, opts) => {
      if (url === '/api/subagents') {
        return Promise.resolve(Response.json({ runs: [{ id: 'run-1', goal: 'Plan', status: 'done' }] }));
      }
      if (url !== '/api/subagents/run') throw new Error('Unexpected URL ' + url);
      window.posts.push([opts.method, JSON.parse(opts.body)]);
      return new Promise(resolve => {
        window.respond = (status, body) => resolve(Response.json(body, { status }));
      });
    };
  });
  await page.goto('http://piplet.test/index.html');
  const form = page.locator('#subagent-form');
  const input = page.locator('#subagent-goal');
  const submit = form.getByRole('button');
  const result = page.locator('#subagents-result');
  const goal = '  Plan  ';
  for (const lang of ['hi', 'te', 'en']) {
    await page.selectOption('#lang-select', lang);
    assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth), lang + ' form overflow');
  }
  await input.fill('   ');
  await input.press('Enter');
  assert.deepEqual(await page.evaluate(() => window.posts), []);

  await input.fill(goal);
  await submit.click();
  await submit.evaluate(el => el.click());
  await input.press('Enter');
  await form.evaluate(el => el.requestSubmit());
  assert.deepEqual(await page.evaluate(() => window.posts), [['POST', { goal: 'Plan' }]]);
  assert.equal(await form.getAttribute('aria-busy'), 'true');
  assert.ok(await submit.isDisabled());
  assert.equal(await result.getAttribute('role'), 'status');
  assert.match(await result.textContent(), /Running sub-agents/);

  await page.evaluate(() => window.respond(503, { error: 'Try again' }));
  await result.filter({ hasText: 'Try again' }).waitFor();
  assert.equal(await input.inputValue(), goal);
  assert.ok(await submit.isEnabled());
  assert.notEqual(await form.getAttribute('aria-busy'), 'true');

  await input.press('Enter');
  await page.evaluate(() => window.respond(200, { summary: 'Done', totalMs: 11 }));
  await page.locator('#subagents-list').filter({ hasText: 'run-1' }).waitFor();
  assert.equal(await result.textContent(), 'Done (11ms)');
  assert.equal(await input.inputValue(), '');
  assert.ok(await submit.isEnabled());
  assert.notEqual(await form.getAttribute('aria-busy'), 'true');

  await input.fill('Run this');
  await submit.click();
  await input.fill('Next draft');
  await page.evaluate(() => window.respond(200, { summary: 'Finished', totalMs: 12 }));
  await result.filter({ hasText: 'Finished' }).waitFor();
  assert.equal(await input.inputValue(), 'Next draft');
  assert.equal(await page.evaluate(() => window.posts.length), 3);
  assert.deepEqual(errors, []);
});

test('mobile form stores one run and restores history after reload', {
  skip: process.env.PIPLET_WORKER_FIXTURE !== '1',
}, async t => {
  const browser = await chromium.launch({
    channel: existsSync(chromium.executablePath()) ? 'chromium' : 'chrome',
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10000);
  const origin = 'http://127.0.0.1:' + Number(process.env.PORT);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.addInitScript(token => sessionStorage.setItem('anku_token', token), process.env.ANKU_TOKEN);
  await page.goto(origin);
  const goal = 'List files for the mobile fixture';
  await page.fill('#subagent-goal', goal);
  let posts = 0;
  page.on('request', req => {
    if (req.url() === origin + '/api/subagents/run' && req.method() === 'POST') posts++;
  });
  await page.locator('#subagent-form').evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
  await page.locator('#subagents-result').filter({ hasText: '3/3' }).waitFor();
  await page.reload();
  const rows = page.locator('#subagents-list li').filter({ hasText: goal });
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(posts, 1);
});

test('Telugu at 390px: Tab to Run, recover from 503, retry once and reload history', {
  skip: process.env.PIPLET_WORKER_FIXTURE !== '1',
}, async t => {
  const browser = await chromium.launch({
    channel: existsSync(chromium.executablePath()) ? 'chromium' : 'chrome',
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  const origin = 'http://127.0.0.1:' + Number(process.env.PORT);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const posts = [];
  const retry = Promise.withResolvers();
  page.on('response', r => { if (r.status() === 429) errors.push('Rate limited: ' + r.url()); });
  await page.route('**/*', async route => {
    const req = route.request();
    if (new URL(req.url()).origin !== origin) return route.abort();
    if (req.url() !== origin + '/api/subagents/run') return route.continue();
    posts.push([req.method(), req.postDataJSON()]);
    if (posts.length === 1) return route.fulfill({ status: 503, json: { error: 'మళ్లీ ప్రయత్నించండి' } });
    // Keep the second submission pending during repeated Enter, then let
    // the real local server execute it and persist its history.
    await retry.promise;
    return route.continue();
  });
  await page.addInitScript(token => sessionStorage.setItem('anku_token', token), process.env.ANKU_TOKEN);
  await page.goto(origin);
  await page.selectOption('#lang-select', 'te');
  const form = page.locator('#subagent-form');
  const input = page.locator('#subagent-goal');
  const submit = form.getByRole('button');
  const result = page.locator('#subagents-result');
  const draft = '  ఫైళ్లను చూపించండి  ';
  assert.equal(await page.locator('html').getAttribute('lang'), 'te');
  assert.equal(await submit.textContent(), 'సబ్-ఏజెంట్లు నడపండి');
  assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth));
  await input.focus();
  await page.keyboard.insertText(draft);
  await page.keyboard.press('Tab');
  assert.ok(await submit.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Enter');
  await result.filter({ hasText: 'లోపం: మళ్లీ ప్రయత్నించండి' }).waitFor();
  assert.ok(await input.evaluate(el => el === document.activeElement), 'focus returns to the draft');
  assert.equal(await input.inputValue(), draft);
  assert.equal(await input.getAttribute('aria-label'), 'సబ్-ఏజెంట్ల లక్ష్యం');
  assert.notEqual(await input.getAttribute('aria-invalid'), 'true');
  assert.ok(await submit.isEnabled());
  assert.equal(await form.getAttribute('aria-busy'), null);
  try {
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    assert.equal(await result.textContent(), 'సబ్-ఏజెంట్లు నడుస్తున్నాయి…');
    assert.equal(await form.getAttribute('aria-busy'), 'true');
    assert.ok(await submit.isDisabled());
  } finally { retry.resolve(); }
  await result.filter({ hasText: '3/3' }).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.ok(await submit.isEnabled());
  assert.equal(await form.getAttribute('aria-busy'), null);
  await page.reload();
  const rows = page.locator('#subagents-list li').filter({ hasText: draft.trim() });
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await page.locator('#lang-select').inputValue(), 'te');
  assert.deepEqual(posts, Array(2).fill(['POST', { goal: draft.trim() }]));
  assert.deepEqual(errors, []);
});
