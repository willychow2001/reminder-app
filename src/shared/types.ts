export const APP_USER_MODEL_ID = 'com.vismed.reminder';

export type Urgency = 'emergency' | 'high' | 'normal' | 'low';
export type TaskStatus = 'open' | 'done' | 'dropped';
export type DueKind = 'none' | 'date' | 'instant';
export type SourceState = 'active' | 'stale' | 'removed' | 'ambiguous';
export type ThemePreference = 'system' | 'light' | 'dark';
export type DeliveryKind =
  | 'toast'
  | 'catchup_summary'
  | 'suppressed_done'
  | 'deferred_quiet_hours';

export interface ProjectRecord {
  id: string;
  name: string;
  sourceNamespace: string | null;
  sourceId: string | null;
  rootPath: string | null;
  sourceRevision: string | null;
  sourceHash: string | null;
  status: SourceState;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface TaskRecord {
  id: string;
  title: string;
  rawInput: string;
  notes: string;
  projectId: string | null;
  urgency: Urgency;
  status: TaskStatus;
  plannedDate: string | null;
  dueKind: DueKind;
  originalDueDate: string | null;
  originalDueAt: string | null;
  dueTimezone: string | null;
  reminderAt: string | null;
  reminderTimezone: string | null;
  reminderRevision: number;
  snoozedUntil: string | null;
  sourceNamespace: string | null;
  sourceId: string | null;
  sourceRevision: string | null;
  sourceHash: string | null;
  sourceText: string | null;
  sourceProvenance: string | null;
  sourceState: SourceState | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deletedAt: string | null;
}

export interface TaskLocalOverride {
  taskId: string;
  localStatus: TaskStatus | null;
  dismissedAt: string | null;
  previousStatus: TaskStatus | null;
  previousCompletedAt: string | null;
  updatedAt: string;
}

export interface ReminderDeliveryRecord {
  deliveryKey: string;
  taskId: string;
  reminderRevision: number;
  scheduledFor: string;
  deliveredAt: string;
  deliveryKind: DeliveryKind;
}

export interface QuietHoursConfig {
  enabled: boolean;
  startLocal: string;
  endLocal: string;
}

export interface AppSettings {
  appTimezone: string;
  theme: ThemePreference;
  quietHours: QuietHoursConfig;
  startHidden: boolean;
  openAtLogin: boolean;
}

export interface RuntimeInfo {
  appName: string;
  appVersion: string;
  appUserModelId: string;
  isPackaged: boolean;
  platform: string;
  arch: string;
  exePath: string;
  userDataPath: string;
  dbPath: string;
  nodeVersion: string;
  electronVersion: string;
  chromeVersion: string;
  v8Version: string;
  systemTimezone: string;
  securityBaseline: {
    sandbox: true;
    contextIsolation: true;
    nodeIntegration: false;
    preloadRemovedGlobalsChecked: true;
  };
}

export interface SqliteProbeResult {
  ok: boolean;
  dbPath: string;
  schemaVersion: number;
  probeTaskId: string | null;
  persistedTitle: string | null;
  totalTasks: number;
  journalMode: string | null;
  error: string | null;
  timestamp: string;
}

export interface BackupRestoreProbeResult {
  ok: boolean;
  backupPath: string;
  integrityOk: boolean;
  schemaVersionMatch: boolean;
  taskCountSource: number;
  taskCountBackup: number;
  settingsCountSource: number;
  settingsCountBackup: number;
  recordsEquivalent: boolean;
  error: string | null;
  timestamp: string;
}

export interface SafeStorageProbeResult {
  ok: boolean;
  asyncApiPresent: boolean;
  asyncEncryptionAvailable: boolean | null;
  roundTripMatched: boolean;
  usedBackendInfo: string;
  error: string | null;
  timestamp: string;
}

export interface ToastProbeResult {
  ok: boolean;
  supported: boolean;
  shown: boolean;
  clicked: boolean;
  failedError: string | null;
  appUserModelId: string;
  timestamp: string;
}

export interface SingleInstanceState {
  lockAcquired: boolean;
  secondInstanceFocusCount: number;
  lastFocusedAt: string | null;
  lastArgvSummary: string[];
}

export interface Phase1DiagnosticsSnapshot {
  runtime: RuntimeInfo;
  singleInstance: SingleInstanceState;
  lastSqliteProbe: SqliteProbeResult | null;
  lastBackupProbe: BackupRestoreProbeResult | null;
  lastSafeStorageProbe: SafeStorageProbeResult | null;
  lastToastProbe: ToastProbeResult | null;
}
