// Run after build:tauri-renderer with Playwright and local Chrome available.
// Only the Tauri transport is simulated. No user data or native app is opened.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { tmpdir } = require('node:os');

function mockDesktop() {
  window.isTauri = true;
  const rows = [];
  window.__TAURI_INTERNALS__ = {
    async invoke(command, { request } = {}) {
      if (command === 'get_open_sticky_notes') return { openTaskIds: [], totalOpen: 0 };
      if (command === 'open_sticky_note') return { label: 'sticky-mock', taskId: request?.taskId ?? null, focusedExisting: false };
      if (command === 'get_shell_status') return {
        runtime: 'tauri', protocolVersion: 1, diagnostics: 'sqlite-toast',
        appVersion: 'test', platform: 'windows', arch: 'x64',
      };
      if (window.fail === command) {
        window.fail = null;
        throw { code: 'DATABASE_ERROR', message: 'Test failure' };
      }
      const now = new Date().toISOString();
      const row = rows.find(item => item.id === request?.id);
      switch (command) {
        case 'list_tasks': {
          const { filter, limit, offset } = request;
          const matches = rows.filter(item => filter === 'all' || item.completed === (filter === 'completed'));
          return { tasks: matches.slice(offset, offset + limit), total: matches.length,
            limit, offset, hasMore: offset + limit < matches.length, schemaVersion: 1 };
        }
        case 'create_task':
          rows.unshift({
            title: request.title,
            notes: request.notes ?? '',
            id: crypto.randomUUID(),
            status: 'open',
            completed: false,
            completedAt: null,
            createdAt: now,
            updatedAt: now,
            dueKind: request.due?.dueKind ?? 'none',
            originalDueDate: request.due?.originalDueDate ?? null,
            originalDueAt: request.due?.originalDueAt ?? null,
            dueTimezone: request.due?.dueTimezone ?? null,
          });
          return rows[0];
        case 'update_task':
          Object.assign(row, {
            ...(request.title !== undefined ? { title: request.title } : {}),
            ...(request.notes !== undefined ? { notes: request.notes } : {}),
            ...(request.due !== undefined ? {
              dueKind: request.due.dueKind,
              originalDueDate: request.due.originalDueDate ?? null,
              originalDueAt: request.due.originalDueAt ?? null,
              dueTimezone: request.due.dueTimezone ?? null,
            } : {}),
            updatedAt: now,
          });
          return row;
        case 'set_task_completed': return Object.assign(row, request, {
          status: request.completed ? 'done' : 'open', completedAt: request.completed ? now : null,
        });
        case 'delete_task':
          rows.splice(rows.indexOf(row), 1);
          return { id: row.id, deleted: true, alreadyDeleted: false, deletedAt: now };
        default: throw new Error(command);
      }
    },
  };
}

async function check(browser) {
  const page = await browser.newPage({ viewport: { width: 760, height: 600 } });
  page.setDefaultTimeout(3000);
  const url = pathToFileURL(path.resolve('dist/tauri-renderer/index.html')).href;
  // Serve the built files at a fake origin so ES modules load under browser CORS rules.
  await page.route('http://localhost/**', route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!/^(index.html|assets\/[\w.-]+)$/.test(file)) return route.abort();
    return route.fulfill({ path: require('node:url').fileURLToPath(new URL(file, url)) });
  });
  await page.goto('http://localhost/index.html');
  const tasks = page.locator('.tasks');
  await tasks.getByText(/desktop app/).waitFor();
  await page.addInitScript(mockDesktop);
  await page.reload();
  const click = name => tasks.getByRole('button', { name, exact: true }).click();
  const dialog = page.getByRole('dialog');
  const title = dialog.getByLabel(/^Title/);
  const notes = dialog.getByLabel(/^Notes/);
  const submit = () => dialog.locator('button').last().click();
  const empty = () => tasks.getByText(/No tasks yet/).waitFor();
  await empty();
  await click('Add task');
  await title.fill('  ');
  await submit();
  await dialog.getByText(/cannot be empty/).waitFor();
  await title.fill('😀'.repeat(201));
  await submit();
  await dialog.getByText(/exceeds 200/).waitFor();
  await title.fill('  Review meeting notes  ');
  await notes.fill('a'.repeat(4001));
  await submit();
  await dialog.getByText(/exceed 4000/).waitFor();
  await notes.fill('Send the revised agenda');
  await page.evaluate(() => { window.fail = 'create_task'; });
  await submit();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await notes.inputValue(), 'Send the revised agenda');
  await submit();
  await click('Edit Review meeting notes');
  await title.fill('Review project notes');
  await notes.fill('Check the agenda\n  Confirm the meeting time');
  await submit();
  await tasks.getByText(/Confirm the meeting time/).waitFor();
  await tasks.getByRole('checkbox').check();
  await click('Open');
  await tasks.getByText('No open tasks.').waitFor();
  await click('Completed');
  await tasks.getByRole('checkbox').click();
  await tasks.getByText('No completed tasks.').waitFor();
  await click('Open');
  await tasks.getByRole('checkbox', { checked: false }).waitFor();
  await click('All');
  await page.evaluate(() => { window.fail = 'list_tasks'; });
  await click('Refresh');
  await tasks.getByRole('alert').waitFor();
  await click('Refresh');
  await click('Delete Review project notes');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
  await page.keyboard.press('Escape');
  await click('Delete Review project notes');
  await submit();
  await empty();
  await page.evaluate(async () => {
    for (let i = 1; i <= 51; i++) await window.__TAURI_INTERNALS__.invoke('create_task',
      { request: { title: 'Task ' + i, notes: '' } });
  });
  await click('Refresh');
  await click('Next');
  await click('Delete Task 1');
  await submit();
  await tasks.getByText('Task 51', { exact: true }).waitFor();
  await page.reload();
  for (const name of ['Book train tickets', 'Review project notes', 'Plan the week']) {
    await click('Add task');
    await title.fill(name);
    if (name.includes('project')) await notes.fill('Check the agenda\nConfirm the meeting time');
    await submit();
  }
  await tasks.getByRole('checkbox').last().check();
  await tasks.locator('input:checked').waitFor();
  const screenshot = path.join(tmpdir(), 'reminder-m12-preview.png');
  await page.screenshot({ path: screenshot });
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.setViewportSize({ width: 360, height: 600 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log('Task UI checks passed.', screenshot);
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try { await check(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
