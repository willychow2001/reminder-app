import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import { App } from './App';
import { TauriShellStatus } from './TauriShellStatus';
import { TaskManager } from './TaskManager';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element in index.html');

createRoot(rootElement).render(
  <StrictMode>
    <App shellKind="tauri" tasks={<TaskManager />} shellNotice={<TauriShellStatus />} />
  </StrictMode>,
);
