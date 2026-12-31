// Run after build:tauri-renderer with Playwright and local Chrome available.
// Only the Tauri transport is simulated. No user data or native app is opened.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { tmpdir } = require('node:os');

function mockSticky(initialMode) {
  window.isTauri = true;
  window.__stickyCalls = [];
  window.__stickyClosed = false;
  window.__stickyEvents = {};
  const now = new Date().toISOString();
  const initialTask = initialMode !== 'new'
    ? {
      id: '550e8400-e29b-41d4-a716-446655440000',
      title: '買牛奶',
      notes: '記得拿低脂\n  順便買雞蛋',
      status: 'open',
      completed: false,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      dueKind: 'none',
      originalDueDate: null,
      originalDueAt: null,
      dueTimezone: null,
      snapshotSequence: 1,
    }
    : null;
  let boundTask = initialTask;
  let sequence = 1;
  const eventHandlers = new Map();
  if (initialMode === 'initial-context-held') window.__holdStickyCommand = 'get_sticky_context';
  if (initialMode === 'initial-read-held') window.__holdStickyCommand = 'get_task';
  const snapshot = () => ({ ...boundTask, snapshotSequence: ++sequence });
  const reply = async (command, value) => {
    if (command === window.__holdStickyCommand) {
      window.__holdStickyCommand = null;
      await new Promise(resolve => { window.__releaseStickyCommand = resolve; });
    }
    return value;
  };

  window.__remoteStickyChange = (patch, reason = 'updated') => {
    const taskId = boundTask.id;
    boundTask = patch === null ? null : { ...boundTask, ...patch };
    if (reason !== null) eventHandlers.get('tasks://changed')({ payload: { taskId, reason } });
  };
  if (initialMode === 'overdue') {
    boundTask = { ...initialTask, dueKind: 'instant', originalDueAt: new Date(Date.now() - 1000).toISOString(), dueTimezone: 'UTC' };
    window.__stickyClock = Date.now();
    Date.now = () => window.__stickyClock;
    const setInterval = window.setInterval;
    window.setInterval = (callback, delay) => {
      if (delay === 30_000) window.__deadlineHeartbeat = callback;
      return setInterval(callback, delay);
    };
  }

  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener() {},
  };

  window.__TAURI_INTERNALS__ = {
    transformCallback(cb) {
      const id = Math.floor(Math.random() * 1e9);
      window.__stickyEvents[id] = cb;
      return id;
    },
    unregisterCallback() {},
    async invoke(command, payload = {}) {
      window.__stickyCalls.push([command, payload]);
      const req = payload.request;
      if (command === 'plugin:event|listen') {
        eventHandlers.set(payload.event, window.__stickyEvents[payload.handler]);
        window.__stickyListening = eventHandlers.has('tasks://changed');
        return payload.handler;
      }
      if (command === 'plugin:event|unlisten') return null;
      switch (command) {
        case 'get_sticky_context':
          return reply(command, {
            label: boundTask ? `sticky-task-${boundTask.id}` : 'sticky-new-550e8400-e29b-41d4-a716-446655440001',
            taskId: boundTask ? boundTask.id : null,
            task: boundTask,
          });
        case 'get_task':
          if (!boundTask) throw { code: 'NOT_FOUND', message: 'Deleted' };
          return reply(command, snapshot());
        case 'create_task':
          boundTask = {
            id: '550e8400-e29b-41d4-a716-446655440002',
            title: req.title.trim(),
            notes: req.notes ?? '',
            status: 'open',
            completed: false,
            completedAt: null,
            createdAt: now,
            updatedAt: now,
            dueKind: req.due?.dueKind ?? 'none',
            originalDueDate: req.due?.originalDueDate ?? null,
            originalDueAt: req.due?.originalDueAt ?? null,
            dueTimezone: req.due?.dueTimezone ?? null,
          };
          return reply(command, snapshot());
        case 'update_task':
          boundTask = {
            ...boundTask,
            ...(req.title !== undefined ? { title: req.title.trim() } : {}),
            ...(req.notes !== undefined ? { notes: req.notes } : {}),
            ...(req.due !== undefined ? {
              dueKind: req.due.dueKind,
              originalDueDate: req.due.originalDueDate ?? null,
              originalDueAt: req.due.originalDueAt ?? null,
              dueTimezone: req.due.dueTimezone ?? null,
            } : {}),
            updatedAt: now,
          };
          return reply(command, snapshot());
        case 'set_task_completed':
          boundTask = { ...boundTask, completed: req.completed, status: req.completed ? 'done' : 'open', completedAt: req.completed ? now : null };
          return reply(command, snapshot());
        case 'delete_task':
          boundTask = null;
          return { id: req.id, deleted: true, alreadyDeleted: false, deletedAt: now };
        case 'close_sticky_note':
          window.__stickyClosed = true;
          return null;
        case 'start_sticky_drag':
        case 'set_sticky_dirty':
        case 'focus_main_window':
          return null;
        case 'open_sticky_note':
          return { label: 'sticky-new-mock', taskId: null, focusedExisting: false };
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    },
  };
}

async function run() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const baseUrl = pathToFileURL(path.resolve('dist/tauri-renderer/sticky.html')).href;
    const serve = async (page) => {
      await page.route('http://localhost/**', route => {
        const file = new URL(route.request().url()).pathname.slice(1);
        if (!/^(sticky\.html|index\.html|assets\/[\w.-]+)$/.test(file)) return route.abort();
        return route.fulfill({ path: require('node:url').fileURLToPath(new URL(file, baseUrl)) });
      });
    };

    // 1. Existing task sticky note
    const page = await browser.newPage({ viewport: { width: 300, height: 280 } });
    page.setDefaultTimeout(3000);
    await serve(page);
    await page.addInitScript(mockSticky, 'existing');
    await page.goto('http://localhost/sticky.html');
    await page.getByPlaceholder('Task title…').waitFor();
    assert.equal(await page.getByPlaceholder('Task title…').inputValue(), '買牛奶');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const shotExisting = path.join(tmpdir(), 'reminder-m21-sticky-existing.png');
    await page.screenshot({ path: shotExisting });

    // Edit title & notes, verify dirty guard on Close, Escape cancels, then Save
    const titleBox = page.getByPlaceholder('Task title…');
    const notesBox = page.getByPlaceholder('Write a note…');
    await titleBox.fill('買牛奶與咖啡');
    await page.getByRole('button', { name: 'Close sticky note' }).click();
    await page.getByText('Save changes before closing?').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('Save changes before closing?').waitFor({ state: 'hidden' });

    await notesBox.fill('記得拿低脂\n  順便買雞蛋\n  外加美式');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();

    // Toggle completed
    await page.getByRole('checkbox', { name: 'Completed: 買牛奶與咖啡' }).click();
    await page.getByRole('status').filter({ hasText: 'Completed' }).waitFor();

    // Inline delete confirmation (Cancel focused first, then confirm Delete closes note)
    await page.getByRole('button', { name: 'Delete task' }).click();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.waitForFunction(() => window.__stickyClosed === true);

    // 2. New note composer
    const newPage = await browser.newPage({ viewport: { width: 300, height: 280 } });
    newPage.setDefaultTimeout(3000);
    await serve(newPage);
    await newPage.addInitScript(mockSticky, 'new');
    await newPage.goto('http://localhost/sticky.html');
    await newPage.getByRole('button', { name: 'Add task' }).click();
    await newPage.getByText(/cannot be empty/).waitFor();
    await newPage.getByPlaceholder('Task title…').fill('準備週會投影片');
    await newPage.getByPlaceholder('Write a note…').fill('確認進度與下週計畫');
    await newPage.getByRole('button', { name: 'Add task' }).click();
    await newPage.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    const shotNew = path.join(tmpdir(), 'reminder-m21-sticky-saved.png');
    await newPage.screenshot({ path: shotNew });

    const openRegression = async (mode = 'existing') => {
      const note = await browser.newPage();
      note.setDefaultTimeout(3500);
      await serve(note);
      await note.addInitScript(mockSticky, mode);
      await note.goto('http://localhost/sticky.html');
      await note.waitForFunction(
        held => window.__stickyListening && (held ? window.__releaseStickyCommand : document.querySelector('.sticky-title-input')),
        mode.startsWith('initial-'),
      );
      return note;
    };
    const change = (note, patch, reason) => note.evaluate(
      ([next, why]) => window.__remoteStickyChange(next, why), [patch, reason],
    );
    const checked = (note, value) => note.getByRole('checkbox', { checked: value }).waitFor();
    const done = { completed: true, status: 'done', completedAt: '2026-01-01T00:00:00Z' };
    const reopened = { completed: false, status: 'open', completedAt: null };
    const released = (note) => note.evaluate(() => {
      const release = window.__releaseStickyCommand;
      window.__releaseStickyCommand = null;
      release();
    });
    const assertBoundResult = async (note, deleteTask, creates) => {
      if (deleteTask) {
        await note.getByText('This task was deleted from your task list.').waitFor();
        assert.equal(await note.getByRole('button', { name: 'Save copy' }).count(), 0);
        await note.keyboard.press('Control+s');
        await note.getByRole('button', { name: 'Close note', exact: true }).click();
        await note.waitForFunction(() => window.__stickyClosed);
      } else {
        await checked(note, true);
        await note.waitForFunction(() => !document.querySelector('.sticky-checkbox').disabled);
      }
      assert.equal(await note.evaluate(() => window.__stickyCalls.filter(([command]) => command === 'create_task').length), creates);
    };
    for (const mode of ['new', 'copy', 'initial-context-held', 'initial-read-held']) {
      for (const deleteTask of [false, true]) {
        const note = await openRegression(mode === 'copy' ? 'existing' : mode);
        const createPending = mode === 'new' || mode === 'copy';
        try {
          if (createPending) {
            await note.getByPlaceholder('Task title…').fill('Committed title');
            await note.getByPlaceholder('Write a note…').fill('Committed draft');
            if (mode === 'copy') {
              await note.evaluate(() => { window.__holdStickyCommand = 'get_task'; });
              await change(note, { title: 'Older title for the original task' });
              await note.waitForFunction(() => window.__releaseStickyCommand);
              await note.evaluate(() => {
                window.__releaseOriginalRead = window.__releaseStickyCommand;
                window.__releaseStickyCommand = null;
              });
              await change(note, null, 'deleted');
            }
            await note.evaluate(() => { window.__holdStickyCommand = 'create_task'; });
            await note.getByRole('button', { name: mode === 'copy' ? 'Save copy' : 'Add task', exact: true }).click();
            await note.waitForFunction(() => window.__releaseStickyCommand);
          }
          await change(note, deleteTask ? null : done, deleteTask ? 'deleted' : 'completed');
          await released(note);
          if (mode === 'copy') {
            if (deleteTask) await note.getByText('This task was deleted from your task list.').waitFor();
            else await checked(note, true);
            await note.evaluate(() => window.__releaseOriginalRead());
          }
          await assertBoundResult(note, deleteTask, createPending ? 1 : 0);
          if (!deleteTask && createPending) {
            assert.equal(await note.getByPlaceholder('Task title…').inputValue(), 'Committed title');
            assert.equal(await note.getByPlaceholder('Write a note…').inputValue(), 'Committed draft');
          }
          console.log(`Binding regression passed: ${mode} → ${deleteTask ? 'delete' : 'complete'}`);
        } finally {
          await note.close();
        }
      }
    }

    // A stale read issued after a create must also lose to events for the newly bound ID.
    for (const deleteTask of [false, true]) {
      const note = await openRegression('new');
      await note.getByPlaceholder('Task title…').fill('Reconciliation pending');
      await note.evaluate(() => { window.__holdStickyCommand = 'get_task'; });
      await note.getByRole('button', { name: 'Add task', exact: true }).click();
      await note.waitForFunction(() => window.__releaseStickyCommand);
      await change(note, deleteTask ? null : done, deleteTask ? 'deleted' : 'completed');
      await released(note);
      await assertBoundResult(note, deleteTask, 1);
      await note.close();
      console.log(`Binding regression passed: held reconciliation → ${deleteTask ? 'delete' : 'complete'}`);
    }

    const synced = await openRegression();
    const savedNotes = synced.getByPlaceholder('Write a note…');
    const load = synced.getByRole('button', { name: 'Load latest' });
    await savedNotes.fill('Unsaved draft');
    await change(synced, { title: 'Remote title', ...done });
    await load.waitFor();
    await change(synced, { title: '買牛奶', ...reopened });
    await checked(synced, false);
    await load.waitFor({ state: 'hidden' });
    assert.equal(await savedNotes.inputValue(), 'Unsaved draft');
    await change(synced, { title: 'Another remote title' });
    await load.waitFor();
    await change(synced, { title: 'Newest title at reload' }, null);
    await load.click();
    await synced.waitForFunction(() => document.querySelector('.sticky-title-input').value === 'Newest title at reload');

    // Force a newer read with an earlier wall clock to win over a held mutation.
    await savedNotes.fill('Saved draft');
    await synced.evaluate(() => { window.__holdStickyCommand = 'update_task'; });
    await synced.getByRole('button', { name: 'Save', exact: true }).click();
    await synced.waitForFunction(() => window.__releaseStickyCommand);
    await change(synced, { ...done, updatedAt: '2026-01-01T00:00:00Z' }, 'completed');
    await checked(synced, true);
    await synced.evaluate(() => {
      window.__releaseStickyCommand();
      window.__releaseStickyCommand = null;
      window.__holdStickyCommand = 'set_task_completed';
    });
    await synced.getByRole('checkbox', { checked: true }).click();
    await synced.waitForFunction(() => window.__releaseStickyCommand);
    await change(synced, { ...done, title: 'Latest from the list' }, 'completed');
    await synced.waitForFunction(() => document.querySelector('.sticky-title-input').value === 'Latest from the list');
    await synced.evaluate(() => window.__releaseStickyCommand());
    await synced.waitForFunction(() => !document.querySelector('.sticky-checkbox').disabled);
    assert.equal(await synced.getByRole('checkbox').isChecked(), true);
    assert.equal(await savedNotes.inputValue(), 'Saved draft');

    await synced.evaluate(() => { window.__holdStickyCommand = 'get_task'; window.__releaseStickyCommand = null; });
    await change(synced, { title: 'Older held read', ...reopened });
    await synced.waitForFunction(() => window.__releaseStickyCommand);
    await change(synced, { title: 'Newest read', ...done });
    await synced.waitForFunction(() => document.querySelector('.sticky-title-input').value === 'Newest read');
    await synced.evaluate(() => window.__releaseStickyCommand());
    await synced.waitForTimeout(100);
    assert.equal(await synced.getByPlaceholder('Task title…').inputValue(), 'Newest read');
    await synced.close();

    for (const reason of ['deleted', 'updated']) {
      const removed = await openRegression();
      await change(removed, null, reason);
      await removed.getByText('This task was deleted from your task list.').waitFor();
      assert.equal(await removed.getByRole('button', { name: 'Save copy' }).count(), 0);
      await removed.keyboard.press('Control+s');
      assert.equal(await removed.evaluate(() => window.__stickyCalls.some(([command]) => command === 'create_task')), false);
      await removed.getByRole('button', { name: 'Close note', exact: true }).click();
      await removed.waitForFunction(() => window.__stickyClosed);
      await removed.close();
    }

    const overdue = await openRegression('overdue');
    await overdue.waitForFunction(() => document.documentElement.dataset.tone === 'red' && window.__deadlineHeartbeat);
    await overdue.evaluate(() => { window.__stickyClock -= 2000; window.__deadlineHeartbeat(); });
    await overdue.waitForFunction(() => document.documentElement.dataset.tone === 'yellow');
    console.log('Sticky UI checks passed.', shotExisting, shotNew);
  } finally {
    await browser.close();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; });
