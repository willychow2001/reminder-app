import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/sticky.css';
import { StickyNoteApp } from './StickyNoteApp';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element in sticky.html');

createRoot(rootElement).render(
  <StrictMode>
    <StickyNoteApp />
  </StrictMode>,
);
