import React, { useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import {
  Activity,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  PhoneCall,
  Play,
  Terminal,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { cn } from '../../lib/utils';
import { BrandMark } from '../ui/BrandMark';
import { Button } from '../ui/Button';

const NAV_ITEMS = [
  { to: '/calls', label: 'Calls Feed', icon: PhoneCall, matchPrefix: '/calls' },
  { to: '/live', label: 'Live Monitor', icon: Activity, matchPrefix: '/live' },
  { to: '/rubrics', label: 'Rubric Builder', icon: FileCheck2, matchPrefix: '/rubrics' },
  { to: '/ops', label: 'Ops Console', icon: Terminal, matchPrefix: '/ops' },
];

export function WorkstationShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const {
    tenantName,
    rateLimit,
    useMocks,
    setUseMocks,
    sidebarCollapsed,
    toggleSidebar,
    wsState,
  } = useAppStore();

  const [bootstrapping, setBootstrapping] = useState(false);

  const handleSandboxDemo = async () => {
    setBootstrapping(true);
    try {
      const res = await apiClient.bootstrapDemoSession();
      await queryClient.invalidateQueries();
      toast.success(`Sandbox session ready: ${res.tenant_name}`, {
        description: `${res.seeded_calls.length} seeded English & Hinglish calls loaded (${res.rate_limit_rpm} rpm).`,
      });
      if (!location.pathname.startsWith('/calls')) {
        navigate('/calls');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to bootstrap sandbox demo');
    } finally {
      setBootstrapping(false);
    }
  };

  const quotaPct = Math.max(
    0,
    Math.min(100, Math.round((rateLimit.remaining_rpm / Math.max(1, rateLimit.limit_rpm)) * 100))
  );

  return (
    <div className="min-h-screen flex bg-[#090B10] text-slate-100">
      {/* Collapsible 224px Left Sidebar */}
      <motion.aside
        initial={false}
        animate={{ width: sidebarCollapsed ? 68 : 224 }}
        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
        className="sticky top-0 h-screen shrink-0 flex flex-col bg-[#11141D] border-r border-white/[0.08] z-30 overflow-hidden"
      >
        {/* Brand Row */}
        <div className="h-14 px-4 flex items-center justify-between border-b border-white/[0.08]">
          <Link
            to="/"
            className="flex items-center overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 rounded-md"
            title="ChatterBetter Home"
          >
            <BrandMark compact={sidebarCollapsed} />
          </Link>
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-white/[0.06] transition-colors shrink-0"
          >
            {sidebarCollapsed ? (
              <ChevronRight className="w-4 h-4" strokeWidth={1.5} />
            ) : (
              <ChevronLeft className="w-4 h-4" strokeWidth={1.5} />
            )}
          </button>
        </div>

        {/* Navigation Items */}
        <nav className="flex-1 px-2.5 py-4 space-y-1" aria-label="Workstation navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = location.pathname.startsWith(item.matchPrefix);
            return (
              <NavLink
                key={item.to}
                to={item.to}
                title={sidebarCollapsed ? item.label : undefined}
                className={cn(
                  'relative flex items-center gap-2.5 h-9 px-2.5 rounded-lg text-sm font-medium transition-colors duration-150 whitespace-nowrap',
                  isActive ? 'text-white' : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.04]'
                )}
              >
                {isActive && (
                  <motion.span
                    layoutId="active-nav-pill"
                    transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                    className="absolute inset-0 rounded-lg bg-[#1C2131] border border-white/[0.1] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                  />
                )}
                <Icon
                  className={cn(
                    'relative z-10 w-4 h-4 shrink-0',
                    isActive ? 'text-indigo-400' : 'text-slate-400'
                  )}
                  strokeWidth={1.5}
                />
                {!sidebarCollapsed && <span className="relative z-10 truncate">{item.label}</span>}
                {item.to === '/live' && wsState === 'connected' && !sidebarCollapsed && (
                  <span className="relative z-10 ml-auto flex items-center gap-1 text-[11px] font-mono text-emerald-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    Live
                  </span>
                )}
              </NavLink>
            );
          })}
        </nav>

        {/* Bottom Back to Landing Link */}
        <div className="p-2.5 border-t border-white/[0.08]">
          <Link
            to="/"
            title="Product Overview"
            className="flex items-center justify-between gap-2 h-9 px-2.5 rounded-lg text-xs font-medium text-slate-400 hover:text-white hover:bg-white/[0.05] transition-colors whitespace-nowrap"
          >
            <span className="truncate">{sidebarCollapsed ? 'Home' : 'Product Overview'}</span>
            {!sidebarCollapsed && <ArrowUpRight className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />}
          </Link>
        </div>
      </motion.aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Demo Mode & Telemetry Bar */}
        <header className="sticky top-0 z-20 h-14 px-5 bg-[#0D1018]/90 backdrop-blur-md border-b border-white/[0.08] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-sm font-medium text-slate-200 truncate">{tenantName}</span>
            <span className="text-slate-600 hidden sm:inline" aria-hidden="true">
              /
            </span>
            <span className="hidden sm:inline text-xs font-mono text-slate-400 whitespace-nowrap">
              {location.pathname === '/calls'
                ? 'Calls Feed'
                : location.pathname.startsWith('/calls/')
                  ? 'Transcript & Auto-QA Studio'
                  : location.pathname === '/live'
                    ? 'Live Stream Monitor'
                    : location.pathname === '/rubrics'
                      ? 'Rubric Builder'
                      : 'Developer Ops & Replay'}
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {/* Rate Limit Quota Indicator */}
            <div
              className="hidden md:flex items-center gap-2.5 px-2.5 h-8 rounded-lg bg-[#141824] border border-white/[0.08]"
              title="Tenant sliding-window rate limit (X-RateLimit-Remaining / X-RateLimit-Limit)"
            >
              <span className="text-xs font-mono tabular-nums text-slate-300 whitespace-nowrap">
                {rateLimit.remaining_rpm} / {rateLimit.limit_rpm} rpm
              </span>
              <div className="w-14 h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className={cn(
                    'h-full rounded-full transition-all duration-300',
                    quotaPct > 30 ? 'bg-emerald-500' : quotaPct > 15 ? 'bg-amber-500' : 'bg-rose-500'
                  )}
                  style={{ width: `${quotaPct}%` }}
                />
              </div>
            </div>

            {/* Mock / Live API Toggle */}
            <div
              className="inline-flex items-center p-0.5 rounded-lg bg-[#141824] border border-white/[0.08]"
              role="group"
              aria-label="API Data Source"
            >
              <button
                type="button"
                onClick={() => {
                  setUseMocks(true);
                  queryClient.invalidateQueries();
                  toast.message('Switched to Mock Sandbox API', {
                    description: 'Using deterministic Hinglish/English data and synthesized 16kHz WAV audio.',
                  });
                }}
                className={cn(
                  'px-2.5 h-7 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                  useMocks
                    ? 'bg-[#22283A] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                )}
              >
                Mock API
              </button>
              <button
                type="button"
                onClick={() => {
                  setUseMocks(false);
                  queryClient.invalidateQueries();
                  toast.message('Switched to Live Gateway API', {
                    description: `Targeting ${import.meta.env.VITE_API_BASE_URL || 'http://localhost:8080'}`,
                  });
                }}
                className={cn(
                  'px-2.5 h-7 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                  !useMocks
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'text-slate-400 hover:text-slate-200'
                )}
              >
                Live API
              </button>
            </div>

            {/* 1-Click Sandbox Demo CTA */}
            <Button
              variant="primary"
              size="sm"
              loading={bootstrapping}
              onClick={handleSandboxDemo}
            >
              <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
              1-Click Sandbox Demo
            </Button>
          </div>
        </header>

        {/* Page Viewport */}
        <main className="flex-1 min-w-0">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
