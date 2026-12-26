import { Loader2 } from "lucide-react";
import { lazy, Suspense } from "react";
import { Outlet, Route, Routes } from "react-router";
import { AppSessionProvider } from "@/components/AppSessionProvider";
import { LocaleSynchronizer } from "@/components/LocaleSynchronizer";
import { ThemeSynchronizer } from "@/components/ThemeSynchronizer";
import { WorkspaceShell } from "@/components/WorkspaceShell";
import RootRedirectPage from "@/pages/RootRedirectPage";

const LoginPage = lazy(() => import("@/pages/LoginPage"));
const InviteAcceptPage = lazy(() => import("@/pages/InviteAcceptPage"));
const HomePage = lazy(() => import("@/pages/HomePage"));
const DatasetsPage = lazy(() => import("@/pages/DatasetsPage"));
const TeamsIndexPage = lazy(() => import("@/pages/TeamsIndexPage"));
const TeamDetailPage = lazy(() => import("@/pages/TeamDetailPage"));
const DatasetStudioPage = lazy(() => import("@/pages/DatasetStudioPage"));
const SettingsPage = lazy(() => import("@/pages/SettingsPage"));

function RouteFallback() {
  return (
    <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-500 dark:bg-neutral-950 dark:text-neutral-400">
      <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
    </div>
  );
}

function WorkspaceLayout() {
  return (
    <WorkspaceShell>
      <Outlet />
    </WorkspaceShell>
  );
}

export function App() {
  return (
    <>
      <ThemeSynchronizer />
      <LocaleSynchronizer />
      <AppSessionProvider>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/" element={<RootRedirectPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/invites" element={<InviteAcceptPage />} />
            <Route element={<WorkspaceLayout />}>
              <Route path="/home" element={<HomePage />} />
              <Route path="/datasets" element={<DatasetsPage />} />
              <Route path="/teams" element={<TeamsIndexPage />} />
              <Route path="/teams/:teamId" element={<TeamDetailPage />} />
            </Route>
            <Route path="/datasets/:datasetId" element={<DatasetStudioPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<RootRedirectPage />} />
          </Routes>
        </Suspense>
      </AppSessionProvider>
    </>
  );
}
