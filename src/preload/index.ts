import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  IPC_CHANNELS,
  type ReminderPreloadApi,
  type SqliteProbeRequest,
  type ToastProbeRequest,
} from '../shared/ipc';
import type { SingleInstanceState } from '../shared/types';

const reminderApi: ReminderPreloadApi = {
  getSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.getSnapshot),
  runSqliteProbe: (req?: SqliteProbeRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.runSqliteProbe, req),
  runBackupProbe: () => ipcRenderer.invoke(IPC_CHANNELS.runBackupProbe),
  runSafeStorageProbe: () => ipcRenderer.invoke(IPC_CHANNELS.runSafeStorageProbe),
  sendTestToast: (req?: ToastProbeRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.sendTestToast, req),
  onSecondInstance: (callback: (state: SingleInstanceState) => void) => {
    if (typeof callback !== 'function') {
      throw new TypeError('onSecondInstance callback must be a function.');
    }
    const listener = (_event: IpcRendererEvent, state: SingleInstanceState): void => {
      callback(state);
    };
    ipcRenderer.on(IPC_CHANNELS.secondInstance, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.secondInstance, listener);
    };
  },
};

contextBridge.exposeInMainWorld('reminderApi', reminderApi);
