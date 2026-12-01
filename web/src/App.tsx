import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MotionConfig } from 'framer-motion';
import { Toaster } from 'sonner';
import { WorkstationShell } from './components/layout/WorkstationShell';
import { LandingPage } from './pages/LandingPage';
import { CallsFeedPage } from './pages/CallsFeedPage';
import { CallStudioPage } from './pages/CallStudioPage';
import { LiveMonitorPage } from './pages/LiveMonitorPage';
import { RubricBuilderPage } from './pages/RubricBuilderPage';
import { OpsConsolePage } from './pages/OpsConsolePage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user">
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<LandingPage />} />
            <Route element={<WorkstationShell />}>
              <Route path="/calls" element={<CallsFeedPage />} />
              <Route path="/calls/:id" element={<CallStudioPage />} />
              <Route path="/live" element={<LiveMonitorPage />} />
              <Route path="/rubrics" element={<RubricBuilderPage />} />
              <Route path="/ops" element={<OpsConsolePage />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>

        <Toaster
          theme="dark"
          position="bottom-right"
          toastOptions={{
            style: {
              background: '#141824',
              border: '1px solid rgba(255,255,255,0.12)',
              color: '#F1F5F9',
              fontFamily: 'var(--font-sans)',
            },
          }}
        />
      </MotionConfig>
    </QueryClientProvider>
  );
}
