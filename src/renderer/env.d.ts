/// <reference types="vite/client" />

import type { ReminderPreloadApi } from '../shared/ipc';

declare global {
  interface Window {
    reminderApi?: ReminderPreloadApi;
  }
}
