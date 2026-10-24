import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { compartirClave, tomarClaveDeLaUrl } from './api';
import { App } from './App';
import './estilos.css';

tomarClaveDeLaUrl();
compartirClave();
createRoot(document.getElementById('raiz')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
