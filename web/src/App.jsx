import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell.jsx';
import { TenantProvider } from './context/TenantContext.jsx';
import { ThemeProvider } from './context/ThemeContext.jsx';
import { ToastProvider } from './context/ToastContext.jsx';
import { DlqPage } from './pages/DlqPage.jsx';
import { JobDetailPage } from './pages/JobDetailPage.jsx';
import { JobsPage } from './pages/JobsPage.jsx';
import { OverviewPage } from './pages/OverviewPage.jsx';
import { SchedulesPage } from './pages/SchedulesPage.jsx';
import { SettingsPage } from './pages/SectionPages.jsx';
import { WorkersPage } from './pages/WorkersPage.jsx';
import { WorkflowsPage } from './pages/WorkflowsPage.jsx';

export function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <TenantProvider>
          <AppShell>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/jobs" element={<JobsPage />} />
            <Route path="/jobs/:id" element={<JobDetailPage />} />
            <Route path="/workflows" element={<WorkflowsPage />} />
            <Route path="/schedules" element={<SchedulesPage />} />
            <Route path="/dlq" element={<DlqPage />} />
            <Route path="/workers" element={<WorkersPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AppShell>
      </TenantProvider>
    </ToastProvider>
  </ThemeProvider>
  );
}
