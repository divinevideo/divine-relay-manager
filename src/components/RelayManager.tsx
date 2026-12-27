// ABOUTME: Main relay administration interface with tabs for events, users, reports, and labels
// ABOUTME: Integrates all NIP-86 moderation tools into a unified dashboard with URL routing

import { useState, useEffect, useCallback, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { EventsList } from "@/components/EventsList";
import { UserManagement } from "@/components/UserManagement";
import { TodayPage, TodayStatus } from "@/components/Today";
import { Reports } from "@/components/Reports";
import { Labels } from "@/components/Labels";
import { DebugPanel } from "@/components/DebugPanel";
import { SettingsDashboard } from "@/components/SettingsDashboard";
import { AgeReview } from "@/components/AgeReview";
import { SexualQuarantine } from "@/components/SexualQuarantine";
import { EnvironmentSelector } from "@/components/EnvironmentSelector";
import { getCurrentEnvironment, getEnvironmentById } from "@/lib/environments";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Server, FileText, Users, Settings, Flag, Tag, Bug, GripVertical, Clock } from "lucide-react";
import { useAppContext } from "@/hooks/useAppContext";
import AdminBar from "@/components/AdminBar";
import { DivineLoginButton } from "@/components/auth/DivineLoginButton";
import { AttributionNotice } from "@/components/auth/AttributionNotice";

// Tab definitions in default order (Reports first for moderation workflow)
const TAB_DEFINITIONS = [
  { id: 'reports', label: 'Reports', icon: Flag },
  { id: 'age-review', label: 'Age Review', icon: Clock },
  { id: 'sexual-quarantine', label: 'Sexual Quarantine', icon: Flag },
  { id: 'events', label: 'Events', icon: FileText },
  { id: 'users', label: 'Users', icon: Users },
  { id: 'labels', label: 'Labels', icon: Tag },
  { id: 'settings', label: 'Settings', icon: Settings },
  { id: 'debug', label: 'Debug', icon: Bug },
] as const;

type TabId = typeof TAB_DEFINITIONS[number]['id'];

const DEFAULT_TAB_ORDER: TabId[] = TAB_DEFINITIONS.map(t => t.id);
const STORAGE_KEY = 'divine-relay-manager:tab-order';

function loadTabOrder(): TabId[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed: unknown = JSON.parse(stored);
      // Keep the saved order of known tabs, once each, and append tabs added
      // since it was saved, so a new tab does not discard a custom order
      if (Array.isArray(parsed)) {
        const saved = [...new Set(parsed)].filter((id): id is TabId => DEFAULT_TAB_ORDER.includes(id as TabId));
        return [...saved, ...DEFAULT_TAB_ORDER.filter(id => !saved.includes(id))];
      }
    }
  } catch {
    // Ignore parse errors
  }
  return DEFAULT_TAB_ORDER;
}

function saveTabOrder(order: TabId[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(order));
  } catch {
    // Ignore storage errors
  }
}

// Map URL paths to tab values
function getTabFromPath(pathname: string): string {
  if (pathname === '/today' || pathname === '/today/') return 'today';
  if (pathname.startsWith('/events')) return 'events';
  if (pathname.startsWith('/users')) return 'users';
  if (pathname.startsWith('/reports')) return 'reports';
  if (pathname.startsWith('/age-review')) return 'age-review';
  if (pathname.startsWith('/sexual-quarantine')) return 'sexual-quarantine';
  if (pathname.startsWith('/labels')) return 'labels';
  if (pathname.startsWith('/settings')) return 'settings';
  if (pathname.startsWith('/debug')) return 'debug';
  return 'reports'; // default
}

// Buzz links to the bare production queue. Never silently switch the
// moderator's environment or load a saved staging queue as production.
function AgeReviewLanding() {
  const { config } = useAppContext();
  const { search } = useLocation();
  const [confirmed, setConfirmed] = useState(false);
  const environment = getCurrentEnvironment(config.relayUrl, config.apiUrl);
  if (!search && !confirmed && environment?.id !== 'production') {
    return (
      <div role="alert" className="space-y-3 p-4">
        <p>For a Buzz alert, select Production above to see the appeal queue.</p>
        <button className="underline" onClick={() => setConfirmed(true)}>
          Continue in {environment?.name ?? 'Custom'}
        </button>
      </div>
    );
  }
  return <AgeReview />;
}

export function RelayManager() {
  const location = useLocation();
  const navigate = useNavigate();
  const params = useParams();
  const { config } = useAppContext();

  const currentTab = getTabFromPath(location.pathname);
  const queryClient = useQueryClient();

  // The Reports screen starts over whenever the environment actually changes,
  // wherever the change is observed: the selector, another browser tab's
  // storage event, or a link that names its environment.
  //
  // The cache is cleared on every change. Several reads carry no environment in
  // their key (resolution state, the ban lists, most of the detail pane's), so
  // they would otherwise serve the old environment's data in the new one, which
  // the selector's own clear missed for a change made in another tab.
  //
  // A report or link in the URL belongs to the environment it was read from;
  // left there, the screen the change remounts would look it up in the new one,
  // reopening it or opening history to search for it. So it is dropped, except
  // a genuine ?event= / ?pubkey= deep link whose &env= names the environment
  // just switched to: the switch was made to open that link.
  //
  // Hold Reports and Users during the switch. They share decision reads, and
  // either could show the previous environment's history before the cache clears.
  // The effect clears the cache and cleans the URL, then settles once the URL
  // no longer carries the old report, even if the router navigates in a later pass.
  //
  // Not handled here: browser Back from the new environment's queue can still
  // return to an earlier report URL of the old environment. That is deferred,
  // with Back and Forward between report URLs, to the follow-up issue.
  const environmentKey = `${config.relayUrl}|${config.apiUrl}`;
  const [settledEnvironmentKey, setSettledEnvironmentKey] = useState(environmentKey);
  const environmentChanged = settledEnvironmentKey !== environmentKey;
  const urlCarriesReport = location.pathname.startsWith('/reports')
    && (location.pathname !== '/reports' || location.search !== '');
  // Only what Reports itself acts on counts as a link: /reports with ?event= or
  // ?pubkey=, and its &env= naming an environment. A report id alongside ?env=
  // is not one, and carries the old report into the new environment.
  const searchParams = new URLSearchParams(location.search);
  const isDeepLink = location.pathname === '/reports'
    && (searchParams.has('event') || searchParams.has('pubkey'));
  const linkEnvironment = getEnvironmentById(searchParams.get('env') ?? '');
  const linkIsForThisEnvironment = isDeepLink && !!linkEnvironment
    && linkEnvironment.relayUrl === config.relayUrl && linkEnvironment.apiUrl === config.apiUrl;
  const stripUrl = environmentChanged && urlCarriesReport && !linkIsForThisEnvironment;
  // The key whose reads the cache holds: the one it was last cleared for, and
  // the settled key whenever nothing is mid-change. A change to a different key
  // clears. A change undone before it settles must not leave the undone key
  // recorded, or the next real switch to it would find it "held" and skip the
  // clear, serving the other environment's reads.
  const cacheHoldsKey = useRef(environmentKey);
  useEffect(() => {
    if (!environmentChanged) {
      cacheHoldsKey.current = environmentKey;
      return;
    }
    if (cacheHoldsKey.current !== environmentKey) {
      queryClient.clear();
      cacheHoldsKey.current = environmentKey;
    }
    if (stripUrl) {
      // Replace: the old environment's report URL does not stay as an entry.
      navigate('/reports', { replace: true });
      return; // settle on the next pass, once the URL is clean
    }
    setSettledEnvironmentKey(environmentKey);
  }, [environmentChanged, stripUrl, environmentKey, navigate, queryClient]);

  // Tab order state with localStorage persistence
  const [tabOrder, setTabOrder] = useState<TabId[]>(loadTabOrder);
  const [draggedTab, setDraggedTab] = useState<TabId | null>(null);
  const [dragOverTab, setDragOverTab] = useState<TabId | null>(null);

  // Save tab order when it changes
  useEffect(() => {
    saveTabOrder(tabOrder);
  }, [tabOrder]);

  // Handle tab changes - navigate to the new route
  const handleTabChange = (value: string) => {
    navigate(`/${value}`);
  };

  // Drag and drop handlers
  const handleDragStart = useCallback((e: React.DragEvent, tabId: TabId) => {
    setDraggedTab(tabId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', tabId);
    // Add a slight delay to show the drag styling
    requestAnimationFrame(() => {
      (e.target as HTMLElement).style.opacity = '0.5';
    });
  }, []);

  const handleDragEnd = useCallback((e: React.DragEvent) => {
    (e.target as HTMLElement).style.opacity = '1';
    setDraggedTab(null);
    setDragOverTab(null);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, tabId: TabId) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (draggedTab && tabId !== draggedTab) {
      setDragOverTab(tabId);
    }
  }, [draggedTab]);

  const handleDragLeave = useCallback(() => {
    setDragOverTab(null);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent, targetTabId: TabId) => {
    e.preventDefault();
    if (!draggedTab || draggedTab === targetTabId) return;

    setTabOrder(prevOrder => {
      const newOrder = [...prevOrder];
      const draggedIndex = newOrder.indexOf(draggedTab);
      const targetIndex = newOrder.indexOf(targetTabId);

      // Remove dragged item and insert at target position
      newOrder.splice(draggedIndex, 1);
      newOrder.splice(targetIndex, 0, draggedTab);

      return newOrder;
    });

    setDraggedTab(null);
    setDragOverTab(null);
  }, [draggedTab]);

  // Get ordered tabs
  const orderedTabs = tabOrder.map(id => TAB_DEFINITIONS.find(t => t.id === id)!);

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-gray-900 dark:to-gray-800">
      <AdminBar />
      {/* Header */}
      <header className="shrink-0 border-b bg-white/80 dark:bg-gray-900/80 backdrop-blur-sm">
        <div className="container mx-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-3">
              <div className="p-2 bg-blue-600 rounded-lg">
                <Server className="h-6 w-6 text-white" />
              </div>
              <div>
                <h1 className="text-2xl font-bold">Divine Relay Admin</h1>
                <p className="text-sm text-muted-foreground">NIP-86 Moderation Tools</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <DivineLoginButton />
              <EnvironmentSelector />
            </div>
          </div>
        </div>
      </header>

      {/* Column layout so anything above the tabs (the attribution notice) takes
          its height out of the tab area instead of pushing the bottom of every
          tab past `overflow-hidden`. `h-full` on Tabs would claim the full
          container height regardless of the notice. */}
      <div className="flex-1 min-h-0 overflow-hidden container mx-auto px-4 py-4 flex flex-col">
        <AttributionNotice />
        {!environmentChanged && <div className="flex mb-2">
          <TodayStatus key={environmentKey} apiUrl={config.apiUrl} />
        </div>}
        <Tabs value={currentTab} onValueChange={handleTabChange} className="flex-1 min-h-0 flex flex-col">
          <TabsList className="shrink-0 grid w-full grid-cols-8">
            {orderedTabs.map((tab) => {
              const Icon = tab.icon;
              const isDragOver = dragOverTab === tab.id;
              return (
                <TabsTrigger
                  key={tab.id}
                  value={tab.id}
                  className={`flex items-center space-x-1 cursor-grab active:cursor-grabbing transition-all ${
                    isDragOver ? 'ring-2 ring-blue-500 ring-offset-1' : ''
                  }`}
                  draggable
                  onDragStart={(e) => handleDragStart(e, tab.id)}
                  onDragEnd={handleDragEnd}
                  onDragOver={(e) => handleDragOver(e, tab.id)}
                  onDragLeave={handleDragLeave}
                  onDrop={(e) => handleDrop(e, tab.id)}
                >
                  <GripVertical className="h-3 w-3 opacity-40 shrink-0" />
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{tab.label}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>

          {currentTab === 'today' && !environmentChanged && (
            <div className="flex-1 min-h-0 overflow-y-auto mt-4">
              <TodayPage key={environmentKey} apiUrl={config.apiUrl} />
            </div>
          )}
          <TabsContent value="events" className="flex-1 min-h-0 overflow-hidden mt-4">
            <EventsList relayUrl={config.relayUrl} />
          </TabsContent>

          {/* Users, Labels and Debug render natural-height content (no h-full
              scroll pane of their own, unlike Events, Reports, Age Review or
              Settings), so their bounded panels must scroll or long content runs
              past the shell's overflow-hidden. */}
          <TabsContent value="users" className="flex-1 min-h-0 overflow-y-auto mt-4">
            {!environmentChanged && <UserManagement selectedPubkey={params.pubkey} />}
          </TabsContent>

          <TabsContent value="reports" className="flex-1 min-h-0 mt-4">
            {/* Keyed by environment: the open report, and every action on it,
                belongs to the relay and API it was read from, so a switch starts
                the screen over instead of leaving a report open that would act
                on the new one. */}
            {!environmentChanged && (
              <Reports
                key={environmentKey}
                relayUrl={config.relayUrl}
                selectedReportId={params.reportId}
              />
            )}
          </TabsContent>

          <TabsContent value="age-review" className="flex-1 min-h-0 mt-4">
            {!environmentChanged && <AgeReviewLanding key={environmentKey} />}
          </TabsContent>

          <TabsContent value="sexual-quarantine" className="flex-1 min-h-0 mt-4">
            <SexualQuarantine />
          </TabsContent>

          <TabsContent value="labels" className="flex-1 min-h-0 overflow-y-auto mt-4">
            <Labels relayUrl={config.relayUrl} />
          </TabsContent>

          <TabsContent value="settings" className="flex-1 min-h-0 mt-4">
            <SettingsDashboard />
          </TabsContent>

          <TabsContent value="debug" className="flex-1 min-h-0 overflow-y-auto mt-4">
            <Card>
              <DebugPanel />
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
