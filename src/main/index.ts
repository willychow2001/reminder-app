import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  session,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  IPC_CHANNELS,
  validateSqliteProbeRequest,
  validateToastRequest,
  type ToastProbeRequest,
} from '../shared/ipc';
import {
  APP_USER_MODEL_ID,
  type BackupRestoreProbeResult,
  type Phase1DiagnosticsSnapshot,
  type RuntimeInfo,
  type SafeStorageProbeResult,
  type SingleInstanceState,
  type SqliteProbeResult,
  type ToastProbeResult,
} from '../shared/types';
import { ReminderDatabase } from './db/database';
import { sendDiagnosticToast } from './services/notifier';
import { probeAsyncSafeStorage } from './services/secretStore';

const PRODUCTION_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const SECOND_INSTANCE_WAIT_TIMEOUT_MS = 15_000;
const SECOND_INSTANCE_SETTLE_DELAY_MS = 500;

interface VerificationCliOptions {
  mode: 'live' | 'reopen';
  reportPath: string | null;
  expectTaskId: string | null;
}

function parseArgValue(argv: readonly string[], prefix: string): string | null {
  for (const arg of argv) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return null;
}

function parseVerificationCliOptions(argv: readonly string[]): VerificationCliOptions | null {
  if (process.env.REMINDER_PHASE1_VERIFY !== '1') {
    return null;
  }
  const modeRaw = parseArgValue(argv, '--phase1-verify=');
  if (modeRaw !== 'live' && modeRaw !== 'reopen') {
    return null;
  }
  return {
    mode: modeRaw,
    reportPath: parseArgValue(argv, '--report='),
    expectTaskId: parseArgValue(argv, '--expect-task-id='),
  };
}

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedParent = path.resolve(parentDir);
  const rel = path.relative(
    process.platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent,
    process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget,
  );
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveSafeReportPath(reportArg: string | null, userDataDir: string): string | null {
  if (!reportArg || reportArg.trim().length === 0) {
    return null;
  }
  const resolved = path.resolve(reportArg.trim());
  if (!resolved.toLowerCase().endsWith('.json')) {
    return null;
  }
  if (!isPathInsideDir(resolved, os.tmpdir()) && !isPathInsideDir(resolved, userDataDir)) {
    return null;
  }
  return resolved;
}

function summarizeSafeArgv(argv: readonly string[]): string[] {
  const flags: string[] = [];
  for (const arg of argv) {
    if (typeof arg !== 'string' || !arg.startsWith('--')) {
      continue;
    }
    const eqIndex = arg.indexOf('=');
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    if (/^--[a-zA-Z0-9_-]{1,64}$/.test(flagName)) {
      flags.push(flagName);
    }
    if (flags.length >= 20) {
      break;
    }
  }
  return flags;
}

function cleanupBackupTempFiles(backupPath: string): void {
  for (const candidate of [backupPath, `${backupPath}-wal`, `${backupPath}-shm`]) {
    rmSync(candidate, { force: true });
  }
}

function writeJsonReport(reportPath: string, payload: unknown): void {
  mkdirSync(path.dirname(reportPath), { recursive: true });
  const tempPath = `${reportPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tempPath, reportPath);
}

function main(): void {
  app.setAppUserModelId(APP_USER_MODEL_ID);

  const lockAcquired = app.requestSingleInstanceLock();
  if (!lockAcquired) {
    app.quit();
    return;
  }

  const singleInstanceState: SingleInstanceState = {
    lockAcquired: true,
    secondInstanceFocusCount: 0,
    lastFocusedAt: null,
    lastArgvSummary: [],
  };

  let mainWindow: BrowserWindow | null = null;
  let database: ReminderDatabase | null = null;
  let lastSqliteProbe: SqliteProbeResult | null = null;
  let lastBackupProbe: BackupRestoreProbeResult | null = null;
  let lastSafeStorageProbe: SafeStorageProbeResult | null = null;
  let lastToastProbe: ToastProbeResult | null = null;
  let onSecondInstanceHook: (() => void) | null = null;
  let isShuttingDown = false;

  const rendererHtmlPath = path.resolve(__dirname, '../renderer/index.html');
  const preloadScriptPath = path.resolve(__dirname, '../preload/index.cjs');

  function getDevRendererUrl(): string | null {
    if (app.isPackaged) {
      return null;
    }
    const candidate = process.env.ELECTRON_RENDERER_URL?.trim();
    return candidate && candidate.length > 0 ? candidate : null;
  }

  function isTrustedAppUrl(rawUrl: string): boolean {
    let parsedCandidate: URL;
    try {
      parsedCandidate = new URL(rawUrl);
    } catch {
      return false;
    }

    const devUrl = getDevRendererUrl();
    if (devUrl) {
      try {
        const parsedExpected = new URL(devUrl);
        return parsedCandidate.origin === parsedExpected.origin;
      } catch {
        return false;
      }
    }

    if (parsedCandidate.protocol !== 'file:') {
      return false;
    }
    try {
      const candidateFilePath = path.resolve(fileURLToPath(parsedCandidate));
      const expectedFilePath = path.resolve(rendererHtmlPath);
      return process.platform === 'win32'
        ? candidateFilePath.toLowerCase() === expectedFilePath.toLowerCase()
        : candidateFilePath === expectedFilePath;
    } catch {
      return false;
    }
  }

  function assertTrustedSender(event: IpcMainInvokeEvent): void {
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error('Untrusted IPC sender: main window is unavailable.');
    }
    if (event.sender !== mainWindow.webContents) {
      throw new Error('Untrusted IPC sender: unexpected WebContents.');
    }
    const senderFrame = event.senderFrame;
    if (!senderFrame) {
      throw new Error('Untrusted IPC sender: missing senderFrame.');
    }
    if (senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('Untrusted IPC sender: subframes are not authorized.');
    }
    if (!isTrustedAppUrl(senderFrame.url)) {
      throw new Error('Untrusted IPC sender: frame URL is outside trusted app origin.');
    }
  }

  function focusMainWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    mainWindow.focus();
  }

  function getDbPath(): string {
    return path.join(app.getPath('userData'), 'reminder.db');
  }

  function requireDatabase(): ReminderDatabase {
    if (!database) {
      throw new Error('Database has not been initialized.');
    }
    return database;
  }

  function getIconPathIfAvailable(): string | undefined {
    const pngCandidate = path.join(app.getAppPath(), 'resources', 'icon.png');
    if (existsSync(pngCandidate)) {
      return pngCandidate;
    }
    const icoCandidate = path.join(app.getAppPath(), 'resources', 'icon.ico');
    if (existsSync(icoCandidate)) {
      return icoCandidate;
    }
    return undefined;
  }

  function buildRuntimeInfo(): RuntimeInfo {
    return {
      appName: app.getName(),
      appVersion: app.getVersion(),
      appUserModelId: APP_USER_MODEL_ID,
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      exePath: app.getPath('exe'),
      userDataPath: app.getPath('userData'),
      dbPath: getDbPath(),
      nodeVersion: process.versions.node,
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      v8Version: process.versions.v8,
      systemTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      securityBaseline: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preloadRemovedGlobalsChecked: true,
      },
    };
  }

  function buildDiagnosticsSnapshot(): Phase1DiagnosticsSnapshot {
    return {
      runtime: buildRuntimeInfo(),
      singleInstance: { ...singleInstanceState },
      lastSqliteProbe,
      lastBackupProbe,
      lastSafeStorageProbe,
      lastToastProbe,
    };
  }

  async function executeSqliteProbe(label?: string): Promise<SqliteProbeResult> {
    const timestamp = new Date().toISOString();
    const dbPath = getDbPath();
    try {
      const db = requireDatabase();
      const probeTaskId = randomUUID();
      const cleanLabel = label && label.length > 0 ? label : 'Phase 1 Feasibility Probe';
      const title = `${cleanLabel} [${probeTaskId}]`;
      const saved = await db.upsertSampleTask({
        id: probeTaskId,
        title,
        rawInput: title,
        notes: 'Persisted across close and reopen',
        urgency: 'high',
        status: 'open',
        dueKind: 'none',
      });
      const readBack = db.getTaskById(saved.id);
      const ok = readBack !== null && readBack.id === probeTaskId && readBack.title === title;
      const result: SqliteProbeResult = {
        ok,
        dbPath,
        schemaVersion: db.getSchemaVersion(),
        probeTaskId,
        persistedTitle: readBack?.title ?? null,
        totalTasks: db.countTasks(),
        journalMode: db.getJournalMode(),
        error: ok ? null : 'Read-back task verification failed.',
        timestamp,
      };
      lastSqliteProbe = result;
      return result;
    } catch (error) {
      const result: SqliteProbeResult = {
        ok: false,
        dbPath,
        schemaVersion: 0,
        probeTaskId: null,
        persistedTitle: null,
        totalTasks: 0,
        journalMode: null,
        error: error instanceof Error ? error.message : String(error),
        timestamp,
      };
      lastSqliteProbe = result;
      return result;
    }
  }

  async function executeBackupProbe(): Promise<BackupRestoreProbeResult> {
    const tempBackupPath = path.join(os.tmpdir(), `reminder-phase1-backup-${randomUUID()}.db`);
    try {
      const db = requireDatabase();
      await db.backupOnline(tempBackupPath);
      const verification = await db.verifyBackupEquivalence(tempBackupPath);
      lastBackupProbe = verification;
      return verification;
    } catch (error) {
      const result: BackupRestoreProbeResult = {
        ok: false,
        backupPath: tempBackupPath,
        integrityOk: false,
        schemaVersionMatch: false,
        taskCountSource: 0,
        taskCountBackup: 0,
        settingsCountSource: 0,
        settingsCountBackup: 0,
        recordsEquivalent: false,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      };
      lastBackupProbe = result;
      return result;
    } finally {
      cleanupBackupTempFiles(tempBackupPath);
    }
  }

  async function executeSafeStorageProbe(): Promise<SafeStorageProbeResult> {
    const result = await probeAsyncSafeStorage();
    lastSafeStorageProbe = result;
    return result;
  }

  async function executeToastProbe(req: ToastProbeRequest): Promise<ToastProbeResult> {
    const iconPath = getIconPathIfAvailable();
    const result = await sendDiagnosticToast(
      {
        ...req,
        ...(iconPath ? { iconPath } : {}),
      },
      focusMainWindow,
      (updated) => {
        lastToastProbe = updated;
      },
    );
    lastToastProbe = result;
    return result;
  }

  function installProductionCsp(): void {
    if (!app.isPackaged && getDevRendererUrl() !== null) {
      return;
    }
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders: Record<string, string[]> = { ...(details.responseHeaders ?? {}) };
      for (const key of Object.keys(responseHeaders)) {
        if (key.toLowerCase() === 'content-security-policy') {
          delete responseHeaders[key];
        }
      }
      responseHeaders['Content-Security-Policy'] = [PRODUCTION_CSP];
      callback({ responseHeaders });
    });
  }

  async function createMainWindow(): Promise<BrowserWindow> {
    const iconPath = getIconPathIfAvailable();
    const win = new BrowserWindow({
      width: 960,
      height: 740,
      minWidth: 720,
      minHeight: 560,
      show: false,
      title: 'Reminder — Phase 1 Feasibility',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#121519' : '#FAFAF8',
      ...(iconPath ? { icon: iconPath } : {}),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        preload: preloadScriptPath,
      },
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    win.webContents.on('will-navigate', (event, navigationUrl) => {
      if (!isTrustedAppUrl(navigationUrl)) {
        event.preventDefault();
      }
    });

    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    win.once('ready-to-show', () => {
      win.show();
    });

    win.on('closed', () => {
      if (mainWindow === win) {
        mainWindow = null;
      }
    });

    mainWindow = win;

    const devUrl = getDevRendererUrl();
    if (devUrl) {
      await win.loadURL(devUrl);
    } else {
      await win.loadURL(pathToFileURL(rendererHtmlPath).toString());
    }

    return win;
  }

  function registerIpcHandlers(): void {
    ipcMain.handle(IPC_CHANNELS.getSnapshot, (event) => {
      assertTrustedSender(event);
      return buildDiagnosticsSnapshot();
    });

    ipcMain.handle(IPC_CHANNELS.runSqliteProbe, async (event, rawPayload) => {
      assertTrustedSender(event);
      const req = validateSqliteProbeRequest(rawPayload);
      return await executeSqliteProbe(req.label);
    });

    ipcMain.handle(IPC_CHANNELS.runBackupProbe, async (event) => {
      assertTrustedSender(event);
      return await executeBackupProbe();
    });

    ipcMain.handle(IPC_CHANNELS.runSafeStorageProbe, async (event) => {
      assertTrustedSender(event);
      return await executeSafeStorageProbe();
    });

    ipcMain.handle(IPC_CHANNELS.sendTestToast, async (event, rawPayload) => {
      assertTrustedSender(event);
      const req = validateToastRequest(rawPayload);
      return await executeToastProbe(req);
    });
  }

  async function runVerificationMode(cli: VerificationCliOptions): Promise<void> {
    const userDataDir = app.getPath('userData');
    const reportPath = resolveSafeReportPath(cli.reportPath, userDataDir);
    if (!reportPath) {
      console.error(
        'Refusing --phase1-verify: --report=<path> must resolve to a .json file inside os.tmpdir() or userData.',
      );
      await database?.close();
      app.exit(1);
      return;
    }

    if (cli.mode === 'reopen') {
      const expectTaskId = cli.expectTaskId?.trim() ?? '';
      if (expectTaskId.length === 0) {
        writeJsonReport(reportPath, {
          mode: 'reopen',
          timestamp: new Date().toISOString(),
          isPackaged: app.isPackaged,
          error: 'Missing --expect-task-id=<uuid>.',
          found: false,
          fieldsEquivalent: false,
        });
        await database?.close();
        app.exit(1);
        return;
      }

      const db = requireDatabase();
      const task = db.getTaskById(expectTaskId);
      const fieldsEquivalent =
        task !== null &&
        task.id === expectTaskId &&
        typeof task.title === 'string' &&
        task.title.length > 0 &&
        task.rawInput === task.title &&
        task.status === 'open' &&
        task.dueKind === 'none' &&
        typeof task.createdAt === 'string' &&
        typeof task.updatedAt === 'string';

      writeJsonReport(reportPath, {
        mode: 'reopen',
        timestamp: new Date().toISOString(),
        isPackaged: app.isPackaged,
        processVersions: {
          node: process.versions.node,
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          v8: process.versions.v8,
        },
        dbPath: getDbPath(),
        schemaVersion: db.getSchemaVersion(),
        journalMode: db.getJournalMode(),
        expectedTaskId: expectTaskId,
        found: task !== null,
        fieldsEquivalent,
        totalTasks: db.countTasks(),
        task,
      });

      await db.close();
      database = null;
      app.exit(task !== null && fieldsEquivalent ? 0 : 1);
      return;
    }

    // cli.mode === 'live'
    await createMainWindow();
    const sqliteProbe = await executeSqliteProbe('Phase 1 Live Verify');
    const backupProbe = await executeBackupProbe();
    const safeStorageProbe = await executeSafeStorageProbe();
    const toastProbe = await executeToastProbe({});

    const report = {
      mode: 'live',
      timestamp: new Date().toISOString(),
      isPackaged: app.isPackaged,
      processVersions: {
        node: process.versions.node,
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        v8: process.versions.v8,
      },
      runtime: buildRuntimeInfo(),
      dbPath: getDbPath(),
      probeTaskId: sqliteProbe.probeTaskId,
      sqliteProbe,
      backupProbe,
      safeStorageProbe,
      toastProbe,
      singleInstance: { ...singleInstanceState },
    };

    writeJsonReport(reportPath, report);

    await new Promise<void>((resolve) => {
      let finalized = false;

      const finalize = async (exitCode: number): Promise<void> => {
        if (finalized) {
          return;
        }
        finalized = true;
        onSecondInstanceHook = null;
        clearTimeout(timeoutHandle);
        report.timestamp = new Date().toISOString();
        report.singleInstance = { ...singleInstanceState };
        writeJsonReport(reportPath, report);
        try {
          await database?.close();
          database = null;
        } finally {
          resolve();
          app.exit(exitCode);
        }
      };

      const scheduleReceiptExit = (): void => {
        setTimeout(() => {
          void finalize(0);
        }, SECOND_INSTANCE_SETTLE_DELAY_MS);
      };

      const timeoutHandle = setTimeout(() => {
        void finalize(1);
      }, SECOND_INSTANCE_WAIT_TIMEOUT_MS);

      if (singleInstanceState.secondInstanceFocusCount >= 1) {
        scheduleReceiptExit();
      } else {
        onSecondInstanceHook = () => {
          scheduleReceiptExit();
        };
      }
    });
  }

  app.on('second-instance', (_event, argv) => {
    focusMainWindow();
    singleInstanceState.secondInstanceFocusCount += 1;
    singleInstanceState.lastFocusedAt = new Date().toISOString();
    singleInstanceState.lastArgvSummary = summarizeSafeArgv(argv);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.secondInstance, { ...singleInstanceState });
    }
    onSecondInstanceHook?.();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    if (isShuttingDown || !database) {
      return;
    }
    event.preventDefault();
    isShuttingDown = true;
    void database
      .close()
      .catch(() => undefined)
      .finally(() => {
        database = null;
        app.quit();
      });
  });

  void app
    .whenReady()
    .then(async () => {
      installProductionCsp();
      database = new ReminderDatabase(getDbPath());
      await database.open();

      registerIpcHandlers();

      const verifyCli = parseVerificationCliOptions(process.argv.slice(1));
      if (verifyCli) {
        await runVerificationMode(verifyCli);
        return;
      }

      await createMainWindow();

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          void createMainWindow();
        } else {
          focusMainWindow();
        }
      });
    })
    .catch(async (error) => {
      console.error('Fatal error during Reminder startup:', error);
      try {
        await database?.close();
      } catch {
        // Ignore cleanup failure on fatal exit.
      }
      app.exit(1);
    });
}

main();
