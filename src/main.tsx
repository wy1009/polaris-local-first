import React from 'react';
import ReactDOM from 'react-dom/client';
import { installBootRescueSurface } from './app/bootstrap/bootRescueSurface';
import { installClientDiagnosticsReporter } from './app/bootstrap/clientDiagnosticsReporter';
import { installGlobalClientErrorLogging } from './app/bootstrap/clientErrorLog';
import { initializeRuntimeStoreLocalDataBackend } from './app/bootstrap/storeLocalDataBackendBootstrap';
import { recordAppRuntimeLogEntry } from './infrastructure/appRuntimeLog';
import { AppErrorBoundary } from './ui/AppErrorBoundary';

import './app/bootstrap/appLayoutSurfaceBootstrap';
import './app/bootstrap/nativeShellBootstrap';
import './styles/tokens.css';
import './styles/base.css';

installGlobalClientErrorLogging();
installClientDiagnosticsReporter();
const rootElement = document.getElementById('root');
const bootRescueSurface = installBootRescueSurface({ root: rootElement });

recordAppRuntimeLogEntry({
  at: Date.now(),
  kind: 'startup',
  title: '应用启动',
  detail: 'app-shell · 空 root boot 面承接到 React 挂载'
});

async function startApplication() {
  // Install the one LocalData backend, reconcile only already-active pointers left behind by old
  // clean builds, then finish or abandon any durable asset-import stage before stores hydrate.
  if(localStorage.getItem('polaris.serverMode') === '1' || new URLSearchParams(location.search).has('server')) {
    const { ServerWorkspace } = await import('./app/sync/ServerWorkspace');
    ReactDOM.createRoot(rootElement!).render(<AppErrorBoundary><ServerWorkspace /></AppErrorBoundary>);
    bootRescueSurface.watchReactRoot();
    return;
  }
  const { AppShell } = await import('./ui/AppShell');
  await initializeRuntimeStoreLocalDataBackend();
  ReactDOM.createRoot(rootElement!).render(
    <React.StrictMode>
      <AppErrorBoundary>
        <AppShell />
      </AppErrorBoundary>
    </React.StrictMode>
  );
  bootRescueSurface.watchReactRoot();
}

void startApplication();
