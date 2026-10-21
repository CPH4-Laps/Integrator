import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { tomarClaveDeLaUrl } from './api';
import { App } from './App';
import './estilos.css';

tomarClaveDeLaUrl();
createRoot(document.getElementById('raiz')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
