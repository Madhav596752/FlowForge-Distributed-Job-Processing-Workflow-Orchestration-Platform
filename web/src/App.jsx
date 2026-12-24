import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell.jsx';
import { TenantProvider } from './context/TenantContext.jsx';
import { ThemeProvider } from './context/ThemeContext.jsx';
import { OverviewPage } from './pages/OverviewPage.jsx';
import { DlqPage, JobsPage, SchedulesPage, SettingsPage } from './pages/SectionPages.jsx';

export function App() {
  return (
    <ThemeProvider>
      <TenantProvider>
        <AppShell>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/jobs" element={<JobsPage />} />
            <Route path="/schedules" element={<SchedulesPage />} />
            <Route path="/dlq" element={<DlqPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AppShell>
      </TenantProvider>
    </ThemeProvider>
  );
}
