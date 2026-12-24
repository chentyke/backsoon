import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { entry } from '../src/store.js';
import { exec, port, until } from './helpers.js';
import { catalogs } from '../src/web/i18n.js';

test.use({ channel: process.env.BACKSOON_TEST_BROWSER || undefined });

// The language menu is a button that opens a listbox of languages, each named in its own script.
async function chooseLanguage(page, locale) {
  await page.locator('#language').click();
  await page.locator(`#language-menu [role=option][lang="${locale}"]`).click();
  await expect(page.locator('#language-menu')).toBeHidden();
}

let dir, url;
test.beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'backsoon-browser-'));
  const env = { ...process.env, BACKSOON_HOME: path.join(dir, 'tasks'), XDG_STATE_HOME: dir, BACKSOON_PORT: String(await port()) };
  const run = (...args) => exec(entry, args, { env, cwd: dir }).then(result => result.stdout.trim());
  const id = await run('start', '--no-panel', '--notify', 'off', '--name', 'Demo', '--', 'echo', 'hello 世界');
  await until(async () => JSON.parse(await run('show', id)).ended);
  url = await run('panel', '--task', id);
});
test.afterAll(() => {
  if (!dir) return;
  const file = path.join(dir, 'backsoon/panel.json');
  if (fs.existsSync(file)) process.kill(JSON.parse(fs.readFileSync(file)).pid);
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const [locale, messages] of Object.entries(catalogs)) {
  test.describe(locale, () => {
    test.use({ locale });
    test('renders task details, accepts a language change and remembers it', async ({ page }) => {
      await page.goto(url);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page).toHaveTitle(messages.pageTitle);
      const dialog = page.getByRole('dialog', { name: 'Demo' });
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('.status')).toHaveText(messages.succeeded);
      await expect(dialog.getByText(messages.command, { exact: true })).toBeVisible();
      await expect(dialog.locator('pre')).toHaveText('hello 世界');
      await page.goto(new URL('/', url).href);
      const row = page.getByRole('button', { name: /Demo/ });
      await row.click();
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('pre')).toHaveText('hello 世界');
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await expect(row).toBeFocused();
      await row.press('Enter');
      await dialog.getByRole('button', { name: messages.closeWindow }).click();
      await expect(dialog).not.toBeVisible();
      const next = locale === 'en' ? 'ja' : 'en';
      const picker = page.getByRole('button', { name: messages.language });
      await picker.click();
      const menu = page.getByRole('listbox', { name: messages.language });
      await expect(menu).toBeVisible();
      await expect(picker).toHaveAttribute('aria-expanded', 'true');
      await expect(menu.getByRole('option', { selected: true })).toHaveAttribute('lang', locale);
      await menu.getByRole('option', { name: next === 'en' ? 'English' : '日本語' }).click();
      await expect(menu).toBeHidden();
      await expect(page.locator('html')).toHaveAttribute('lang', next);
      // the button and menu are now named in the new language
      await expect(page.getByRole('button', { name: catalogs[next].language })).toHaveAttribute('aria-expanded', 'false');
      await expect(row.locator('.status')).toHaveText(catalogs[next].succeeded);
      await page.goto(url);
      await expect(dialog.getByRole('button', { name: catalogs[next].closeWindow })).toBeVisible();
      await expect(page.locator('pre')).toHaveText('hello 世界');
    });
  });
}

test('the task shadow follows the window through opening, closing and an early dismissal', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  await page.goto(new URL('/', url).href);
  const dialog = page.locator('#task-window');
  const row = page.locator('main .summary').first();
  const sample = (opening, interrupt = false) => row.evaluate((button, { opening, interrupt }) => {
    const surface = document.querySelector('#task-window .surface');
    const dismiss = document.querySelector('#dismiss');
    const shadow = () => getComputedStyle(surface).boxShadow;
    (opening ? button : dismiss).click();
    const motion = surface.getAnimations()[0];
    const duration = motion.effect.getTiming().duration;
    motion.pause();
    motion.currentTime = 0;
    const start = shadow();
    motion.currentTime = duration / 4;
    const midway = shadow();
    if (interrupt) {
      dismiss.click();
      return { midway, resumed: shadow() };
    }
    motion.currentTime = duration;
    const end = shadow();
    motion.finish();
    return { start, midway, end };
  }, { opening, interrupt });

  const card = await row.evaluate(button => getComputedStyle(button.closest('.card')).boxShadow);
  const opening = await sample(true);
  await expect(dialog).not.toHaveAttribute('data-phase', 'morph');
  const sheet = await dialog.locator('.sheet').evaluate(el => getComputedStyle(el).boxShadow);
  expect(opening.start).toBe(card);
  expect(opening.end).toBe(sheet);
  expect([card, sheet]).not.toContain(opening.midway);
  const closing = await sample(false);
  expect(closing.start).toBe(sheet);
  expect(closing.end).toBe(card);
  await expect(dialog).not.toBeVisible();
  const { midway, resumed } = await sample(true, true);
  expect(resumed).toBe(midway);
  await expect(dialog).not.toBeVisible();
});

test('language menu works from the keyboard and closes when focus or a click leaves it', async ({ page }) => {
  await page.goto(new URL('/', url).href);
  await chooseLanguage(page, 'en');
  const picker = page.locator('#language'), menu = page.locator('#language-menu');
  await picker.focus();
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await expect(menu).toBeFocused();
  await expect(menu).toHaveAttribute('aria-activedescendant', 'language-en');
  await page.keyboard.press('End');
  await expect(menu).toHaveAttribute('aria-activedescendant', 'language-ko');
  await page.keyboard.press('ArrowDown');
  await expect(menu).toHaveAttribute('aria-activedescendant', 'language-en');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(menu).toHaveAttribute('aria-activedescendant', 'language-ja');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(picker).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');

  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(picker).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(picker.locator('.picker-value')).toHaveText('简体中文');
  await expect(page.locator('#language-zh-CN')).toHaveAttribute('aria-selected', 'true');

  // type-ahead, then Space chooses
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('e');
  await expect(menu).toHaveAttribute('aria-activedescendant', 'language-en');
  await page.keyboard.press(' ');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');

  await picker.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu).toBeHidden();
  await picker.click();
  await expect(menu).toBeVisible();
  await page.locator('h1').click();
  await expect(menu).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('a real batch shows each command and a localized summary in the narrow panel', async ({ page }) => {
  const env = { ...process.env, BACKSOON_HOME: path.join(dir, 'tasks'), XDG_STATE_HOME: dir, BACKSOON_LANG: 'en' };
  const run = (...args) => exec(entry, args, { env, cwd: dir }).then(result => result.stdout.trim());
  const id = await run('start', '--batch', '--no-panel', '--notify', 'off', '--name', 'Batch',
    '--', 'echo', 'one', ':::', 'sh', '-c', 'while [ ! -f release-batch ]; do sleep .05; done; exit 7');
  try {
    await page.setViewportSize({ width: 370, height: 650 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(new URL('/tasks/' + id, url).href);
    const dialog = page.getByRole('dialog', { name: 'Batch' });
    await expect(dialog.locator('.big-num')).toHaveText('50%');
    await expect(dialog.locator('#activities .activity')).toHaveCount(2);
    await expect(dialog.locator('pre')).toContainText('[1] one');
    fs.writeFileSync(path.join(dir, 'release-batch'), '');
    await expect(dialog).toHaveAttribute('data-state', 'failed');
    await expect(dialog.locator('.hint')).toContainText('2 commands, 1 succeeded, 1 failed');
    await expect(dialog.locator('#activities .activity').first()).toContainText('[2]');
    await page.keyboard.press('Escape');
    await chooseLanguage(page, 'zh-CN');
    const row = page.getByRole('button', {name:/Batch/});
    await expect(row).toContainText('共 2 条命令，成功 1 条，失败 1 条');
    await row.click();
    await expect(dialog.locator('.hint')).toContainText('共 2 条命令，成功 1 条，失败 1 条');
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  } finally {
    fs.writeFileSync(path.join(dir, 'release-batch'), '');
    await until(async () => JSON.parse(await run('show', id)).ended);
  }
});

test('compact sidebar keeps checks grouped and unchanged polls preserve expanded shards', async ({ page }) => {
  await page.setViewportSize({ width: 370, height: 650 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  const task = { id:'demo', name:'PR checks', status:'running', argv:['gh','pr','checks','--watch'], started:100,
    activities: [{id:'2',kind:'checks',name:'UI (2/2)',group:'UI',state:'inQueue'},
      {id:'1',kind:'checks',name:'UI (1/2)',group:'UI',state:'failed'}] };
  await page.route('**/api/tasks', route => route.fulfill({json:[task]}));
  await page.route('**/api/logs/demo', route => route.fulfill({json:['sample log']}));
  await page.goto(new URL('/', url).href);
  const row = page.getByRole('button',{name:/PR checks/});
  await expect(row).toContainText('UI (1/2)');
  const rect = await row.boundingBox();
  expect(rect.height).toBeLessThan(60);
  await row.click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#activities summary').click();
  await expect(dialog.locator('.activity').first()).toContainText('UI (1/2)');
  task.activities[0].state = 'running';
  await expect(dialog.locator('.activity').last()).toContainText('Running');
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await page.mouse.click(1,1);
  await expect(dialog).not.toBeVisible();
  await expect(row).toBeFocused();
});

test('an attached download shows measured work and observation time alongside the original command', async ({ page }) => {
  const task = { id:'download', name:'ISO', status:'running', argv:['curl','-o','download.iso','https://example.org/image.iso'], attached_cwd:'/downloads',
    attached_pid:123, started:Date.now()/1000 - 15, percent:75, stage:'6 / 8 GB', activities:[
      {id:'iso', name:'Download',kind:'step',state:'running'}, {id:'verify',name:'Checksum',kind:'step',state:'inQueue'}] };
  await page.route('**/api/tasks', route => route.fulfill({json:[task]}));
  await page.route('**/api/logs/download', route => route.fulfill({json:[]}));
  await page.goto(new URL('/', url).href);
  const row = page.getByRole('button',{name:/ISO/});
  await expect(row).toContainText('6 / 8 GB');
  await row.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.dialog-head .duration')).toContainText('Monitoring for');
  await expect(dialog.locator('.big-num')).toHaveText('75%');
  await expect(dialog.locator('#activities')).toContainText('Checksum');
  await expect(dialog.locator('.console')).toBeHidden();
  await expect(dialog.locator('.command')).toHaveText('curl -o download.iso https://example.org/image.iso');
  task.progress_error = 'Checksum: invalid step state';
  await expect(dialog.locator('.hint')).toContainText('Progress update unavailable');
  await dialog.locator('#metadata summary').click();
  await expect(dialog.locator('#metadata')).toContainText(task.progress_error);
});

test('an open observation follows its row into Finished without inventing a result', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const task = { id: 'observe', name: 'Observer', status: 'running', argv: ['sleep', '30'],
    started: 100, attached_pid: 123, percent: null };
  await page.route('**/api/tasks', route => route.fulfill({ json: [task] }));
  await page.route('**/api/logs/observe', route => route.fulfill({ json: [] }));
  await page.goto(new URL('/', url).href);
  await page.locator('#running .summary').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveAttribute('data-layout', 'indeterminate');
  Object.assign(task, { status: 'exited', ended: 115, code: null });
  const row = page.locator('#ended .card');
  for (const surface of [row, dialog]) {
    await expect(surface).toHaveAttribute('data-state', 'exited');
    await expect(surface.locator('.glyph')).toHaveAttribute('data-key', 'exited');
    await expect(surface.locator('.status')).toHaveText(catalogs.en.exited);
    await expect(surface.locator('.duration')).toHaveText('Monitoring for 15s');
  }
  await expect(row.locator('progress')).not.toHaveAttribute('value', /.+/);
  await page.keyboard.press('Escape');
  await expect(row.getByRole('button')).toBeFocused();
});


test('setup guide shows partial, unavailable and confirmed access and supports five languages', async ({ page }) => {
  const child = fork(entry, ['_onboard'], { cwd: dir, env: { ...process.env, CODEX_HOME: path.join(dir, 'codex-mock') },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const [reply] = await once(child, 'message');
    const status = { rules: true, trusted: 1, total: 5, file: '~/.codex/AGENTS.md', preview: '<!-- BackSoon: start -->' };
    await page.route('**/api/setup', route => route.fulfill({json:status}));
    await page.goto(reply.value);
    for (const [locale, messages] of Object.entries(catalogs)) {
      await chooseLanguage(page, locale);
      await expect(page).toHaveTitle(messages.guideTitle);
      await expect(page.locator('#rules')).toHaveText(messages.guideAdded);
      await expect(page.locator('#hooks')).toHaveText(messages.guideCount.replace('{trusted}', '1').replace('{total}', '5'));
    }
    await chooseLanguage(page, 'en');
    status.trusted = null;
    status.rules = false;
    await page.getByRole('button', {name:'Check again'}).click();
    await expect(page.locator('#rules')).toHaveText(catalogs.en.guideMissing);
    await expect(page.locator('#hooks')).toHaveText(catalogs.en.guideUnknown);
    await expect(page.locator('#rules-fix')).toHaveAttribute('data-open', 'true');
    await expect(page.locator('#preview-file')).toHaveText(catalogs.en.guidePreview.replace('{file}', 'AGENTS.md'));
    await expect(page.locator('#preview-file code')).toHaveAttribute('title', '~/.codex/AGENTS.md');
    // Trust is explained for the Codex app, naming its controls, and for the CLI.
    await expect(page.locator('#how-desktop')).toBeVisible();
    await expect(page.locator('#how-desktop')).toContainText(catalogs.en.guideAppTrustAll);
    await page.getByRole('tab', { name: catalogs.en.guideTabCli }).click();
    await expect(page.locator('#how-cli')).toContainText('/hooks');
    await expect(page.locator('#how-desktop')).toBeHidden();
    await chooseLanguage(page, 'zh-TW');
    await page.getByRole('tab', { name: catalogs['zh-TW'].guideTabDesktop }).click();
    await expect(page.locator('#how-desktop')).toContainText(catalogs['zh-TW'].guideAppHooks);
    await expect(page.locator('#preview')).toContainText(catalogs['zh-TW'].agentsRuleStart);
    await expect(page.locator('#preview')).toContainText(catalogs['zh-TW'].agentsRuleProgress);
    await chooseLanguage(page, 'en');
    await expect(page.locator('#overall')).toHaveText(catalogs.en.guideStateUnknown);
    status.trusted = 5;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#hooks')).toHaveText(catalogs.en.guideReady);
    await expect(page.locator('#how')).toBeHidden();
    // Only the hooks are required: the optional rule stays on offer.
    await expect(page.locator('#overall')).toHaveText(catalogs.en.guideAllSet);
    await expect(page.locator('#lede')).toHaveText(catalogs.en.guideDoneBody);
    await expect(page.locator('#step-rules')).toHaveAttribute('data-state', 'offer');
    await expect(page.locator('#setup')).not.toHaveAttribute('data-complete');
    await expect(page.locator('#setup .mark')).toBeHidden();
    // Settling the rule leaves nothing to do: the sign is hung, with confetti
    // that clears itself away.
    await page.getByRole('button', { name: catalogs.en.guideSkip }).click();
    await expect(page.locator('#setup')).toHaveAttribute('data-complete');
    await expect(page.locator('#setup .mark')).toBeVisible();
    await expect(page.locator('.confetti i').first()).toBeAttached();
    await expect(page.locator('.confetti')).toHaveCount(0, { timeout: 5000 });
    // Checking again does not celebrate a second time.
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.locator('#recheck')).toBeEnabled();
    await expect(page.locator('.confetti')).toHaveCount(0);
  } finally {
    child.kill();
  }
});

test('setup guide adds the recommended rule only after confirmation, and can skip or remove it', async ({ page }) => {
  const codex = path.join(dir, 'codex-guide'), file = path.join(codex, 'AGENTS.md');
  const child = fork(entry, ['_onboard'], { cwd: dir, env: { ...process.env, CODEX_HOME: codex },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const [reply] = await once(child, 'message');
    await page.goto(reply.value);
    await chooseLanguage(page, 'en');
    const rules = page.locator('#step-rules');
    await expect(rules).toHaveAttribute('data-state', 'offer', { timeout: 15000 });
    await expect(page.locator('#preview')).toContainText('backsoon start -- COMMAND');
    expect(fs.existsSync(file)).toBe(false);

    await page.getByRole('button', { name: catalogs.en.guideSkip }).click();
    await expect(rules).toHaveAttribute('data-state', 'skipped');
    await page.reload();
    await expect(rules).toHaveAttribute('data-state', 'skipped', { timeout: 15000 });
    expect(fs.existsSync(file)).toBe(false);

    await page.getByRole('button', { name: catalogs.en.guideReconsider }).click();
    // The rule is written in the language the page shows.
    await chooseLanguage(page, 'ja');
    await page.getByRole('button', { name: catalogs.ja.guideAddRules }).click();
    await expect(rules).toHaveAttribute('data-state', 'added');
    await expect(page.locator('#rules')).toHaveText(catalogs.ja.guideAdded);
    expect(fs.readFileSync(file, 'utf8')).toContain(catalogs.ja.agentsRuleFollowUp);
    await chooseLanguage(page, 'en');

    await page.getByRole('button', { name: catalogs.en.guideRemoveRules }).click();
    await expect(rules).toHaveAttribute('data-state', 'offer');
    expect(fs.readFileSync(file, 'utf8')).toBe('');

    // Without the token from the guide's URL, the write is refused.
    const refused = await page.evaluate(() => fetch('/api/rules', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BackSoon-Guide': '1' }, body: '{"enabled":true}' }).then(r => r.status));
    expect(refused).toBe(403);
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  } finally {
    child.kill();
  }
});

test('once setup is done the guide offers the sample task, sends it once and can retry a failure', async ({ page }) => {
  const child = fork(entry, ['_onboard'], { cwd: dir, env: { ...process.env, CODEX_HOME: path.join(dir, 'codex-demo') },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const [reply] = await once(child, 'message');
    const status = { rules: false, trusted: 5, total: 5, file: '~/.codex/AGENTS.md', demo: 'ready' };
    const sends = [];
    let failing = true;
    await page.route('**/api/setup', route => route.fulfill({ json: status }));
    await page.route('**/api/demo', route => {
      sends.push(route.request().postDataJSON());
      if (failing) return route.fulfill({ status: 502, json: { state: 'failed', detail: 'no app server' } });
      status.demo = 'queued';
      return route.fulfill({ json: { state: 'queued', detail: '' } });
    });
    await page.goto(reply.value);
    await chooseLanguage(page, 'en');
    const card = page.locator('#step-demo');
    // Not offered while the rule is still undecided.
    await expect(page.locator('#step-rules')).toHaveAttribute('data-state', 'offer');
    await expect(card).toBeHidden();
    await page.getByRole('button', { name: catalogs.en.guideSkip }).click();
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute('data-state', 'try');
    await expect(page.locator('#demo')).toHaveText(catalogs.en.guideDemoBody);
    await expect(page.locator('#lede')).toHaveText(catalogs.en.guideDoneBodyDemo);

    await page.getByRole('button', { name: catalogs.en.guideDemoStart }).click();
    await expect(card).toHaveAttribute('data-state', 'failed');
    await expect(page.locator('#demo-error')).toHaveText(catalogs.en.guideDemoError.replace('{error}', 'no app server'));

    failing = false;
    await chooseLanguage(page, 'ko');
    await page.getByRole('button', { name: catalogs.ko.guideDemoStart }).click();
    await expect(card).toHaveAttribute('data-state', 'sent');
    await expect(page.locator('#demo')).toHaveText(catalogs.ko.guideDemoSent);
    await expect(page.locator('#lede')).toHaveText(catalogs.ko.guideDoneBody);
    await expect(page.locator('#demo-fix')).toHaveAttribute('data-open', 'false');
    await expect(page.locator('#demo-error')).toBeHidden();
    expect(sends).toEqual([{ locale: 'en' }, { locale: 'ko' }]);

    // After a reload the server still knows it was sent.
    await page.reload();
    await expect(card).toHaveAttribute('data-state', 'sent');

    // Outside a Codex chat there is nothing to offer.
    status.demo = null;
    await page.reload();
    await expect(page.locator('#step-rules')).toHaveAttribute('data-state', 'skipped');
    await expect(card).toBeHidden();
  } finally {
    child.kill();
  }
});

test('a confirmed completion shows that its original chat started processing it', async ({ page }) => {
  const task = { id:'confirmed', name:'Build', status:'failed', code:1, started:100, ended:110, argv:['make'],
    notice:{state:'resumed', turnId:'turn', issues:0} };
  await page.route('**/api/tasks', route => route.fulfill({json:[task]}));
  await page.route('**/api/logs/confirmed', route => route.fulfill({json:['make failed']}));
  await page.goto(new URL('/', url).href);
  await page.getByRole('button', {name:/Build/}).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#metadata summary').click();
  await expect(dialog.locator('dl')).toContainText(catalogs.en.resumed);
  await expect(dialog.locator('.dialog-head .status')).toHaveText(catalogs.en.failed);
});

test('a queued notification that did not resume the chat says how to deliver it', async ({ page }) => {
  const task = { id:'idle', name:'Build', status:'failed', code:1, started:100, ended:110, argv:['make'],
    notice:{state:'queued', resumed:false, issues:0, detail:'Warning: could not resume thread'} };
  await page.route('**/api/tasks', route => route.fulfill({json:[task]}));
  await page.route('**/api/logs/idle', route => route.fulfill({json:['make: *** [all] Error 1']}));
  await page.goto(new URL('/', url).href);
  await page.getByRole('button', {name:/Build/}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.hint')).toContainText(catalogs.en.queuedIdle);
  await dialog.locator('#metadata summary').click();
  await expect(dialog.locator('dl')).toContainText(catalogs.en.queuedIdle);
});

test('a queued notification shows the resume warning only inside task details', async ({ page }) => {
  const task = { id:'done', name:'Build', status:'succeeded', code:0, started:100, ended:110, argv:['make'],
    notice:{state:'queued', issues:0, detail:'Warning: could not resume thread'} };
  await page.route('**/api/tasks', route => route.fulfill({json:[task]}));
  await page.route('**/api/logs/done', route => route.fulfill({json:['Built successfully']}));
  await page.goto(new URL('/', url).href);
  await page.getByRole('button', {name:/Build/}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.hint')).toHaveText(catalogs.en.queued);
  const warning = dialog.getByText(task.notice.detail, {exact:true});
  await expect(warning).toBeHidden();
  await dialog.locator('#metadata summary').click();
  await expect(warning).toBeVisible();
  await expect(dialog.locator('.dialog-head .status')).toHaveText(catalogs.en.succeeded);
});

test('the installed version stays visible offline and no update appears for a checkout', async ({ page }) => {
  await page.goto(new URL('/', url).href);
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), 'package.json')));
  await expect(page.locator('#version')).toHaveText('v' + pkg.version);
  await expect(page.locator('#update')).toBeHidden();
  await page.route('**/api/update', route => route.abort());
  await page.reload();
  await expect(page.locator('#version')).toHaveText('v' + pkg.version);
  await expect(page.locator('#update')).toBeHidden();
  await expect(page.locator('#connection')).toHaveClass('online');
});

test('an available update can be retried and reloads the same narrow panel in the chosen language', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 620 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let current = '0.2.4+async.2', clicks = 0, release;
  const pause = new Promise(resolve => { release = resolve; });
  await page.route('**/api/version', route => route.fulfill({json:{ version:current, token:'panel-token' }}));
  await page.route('**/api/update', async route => {
    const request = route.request();
    if (request.method() === 'GET')
      return route.fulfill({json:{ latest:current === '0.2.5' ? null : '0.2.5' }});
    expect(request.headers()['x-backsoon-token']).toBe('panel-token');
    expect(request.postDataJSON()).toEqual({latest:'0.2.5'});
    if (++clicks === 1) {
      await pause;
      return route.fulfill({status:409, json:{error:'updateFailed'}});
    }
    current = '0.2.5';
    return route.fulfill({json:{version:current}});
  });
  const base = new URL('/chats/origin', url).href;
  await page.goto(base);
  const button = page.locator('#update');
  for (const locale of ['ja', 'ko', 'zh-TW', 'en', 'zh-CN']) {
    await chooseLanguage(page, locale);
    await expect(button).toHaveText('');
    await expect(button.locator('svg')).toBeVisible();
    await expect(button).toHaveAccessibleName(catalogs[locale].updateTo.replace('{version}', '0.2.5'));
    await expect(page.locator('#version')).toHaveText('v0.2.4+async.2');
    expect(await page.locator('.bar').evaluate(bar => bar.scrollWidth <= bar.clientWidth && bar.clientHeight === 56)).toBe(true);
  }
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveAccessibleName('更新中…');
  await expect(button).toHaveAttribute('aria-busy', 'true');
  release();
  await expect(page.getByRole('alert')).toHaveText(catalogs['zh-CN'].updateFailed);
  await button.click();
  await expect(page.locator('#version')).toHaveText('v0.2.5');
  await expect(page.locator('#update')).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  expect(page.url()).toBe(base);
  expect(clicks).toBe(2);
});

test('a finished workflow keeps its conclusion and stops re-reading logs after a successful load', async ({ page }) => {
  const task = { id: 'build', name: 'CI run', started: 100, status: 'running', argv: ['gh', 'run', 'watch', '17'] };
  let refreshes = 0, reads = 0;
  await page.route('**/api/tasks', route => {
    refreshes++;
    return route.fulfill({ json: [task] });
  });
  await page.route('**/api/logs/build', route => {
    if (!task.ended) return route.fulfill({ json: ['Building'] });
    if (++reads === 1) return route.fulfill({ status: 503 });
    return route.fulfill({ json: ['Error: missing file', '…', 'Cleanup'] });
  });
  await page.goto(new URL('/', url).href);
  await page.getByRole('button', { name: /CI run/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('pre')).toHaveText('Building');
  Object.assign(task, { status: 'failed', code: 0, ended: 110, workflow_conclusion: 'failure' });
  await expect(dialog.locator('pre')).toHaveText(catalogs.en.logError);
  await expect(dialog.locator('pre')).toContainText('Error: missing file');
  const message = catalogs.en.workflowConclusion.replace('{conclusion}', 'failure');
  await expect(dialog.locator('.hint')).toHaveText(message);
  await expect(page.locator('#ended .context')).toHaveText(message);
  const after = refreshes;
  await expect.poll(() => refreshes).toBeGreaterThan(after + 1);
  expect(reads).toBe(2);
});
