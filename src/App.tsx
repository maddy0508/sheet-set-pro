import { Capacitor } from '@capacitor/core';
import { BrowserRouter, HashRouter, Route, Routes } from 'react-router-dom';
import { AuthGate } from '@/auth/AuthGate';
import { AppStoreProvider } from '@/data/store';
import { AppShell } from '@/layout/AppShell';
import { DataGate } from '@/layout/DataGate';
import { Dashboard } from '@/pages/Dashboard';
import { Customers } from '@/pages/Customers';
import { Jobs } from '@/pages/Jobs';
import { JobWorkspace } from '@/pages/JobWorkspace';
import { CataloguePage } from '@/pages/Catalogue';
import { SettingsPage } from '@/pages/Settings';
import { ConflictsPage } from '@/pages/Conflicts';

/**
 * A packaged app has no server to rewrite a path back to index.html, so the native shell uses hash
 * routes and the browser keeps ordinary paths.
 */
const Router = Capacitor.isNativePlatform() ? HashRouter : BrowserRouter;

export default function App() {
  return (
    <AuthGate>
      <AppStoreProvider>
        <Router>
          <DataGate>
            <Routes>
              <Route element={<AppShell />}>
                <Route index element={<Dashboard />} />
                <Route path="customers" element={<Customers />} />
                <Route path="jobs" element={<Jobs />} />
                <Route path="jobs/:jobId" element={<JobWorkspace />} />
                <Route path="catalogue" element={<CataloguePage />} />
                <Route path="settings" element={<SettingsPage />} />
                <Route path="conflicts" element={<ConflictsPage />} />
                <Route
                  path="*"
                  element={
                    <div className="empty">
                      <strong>Page not found</strong>
                      <p>The page you requested does not exist.</p>
                    </div>
                  }
                />
              </Route>
            </Routes>
          </DataGate>
        </Router>
      </AppStoreProvider>
    </AuthGate>
  );
}
