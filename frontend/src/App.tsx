import { Outlet, Route, Routes } from "react-router";
import { AppSessionProvider } from "@/components/AppSessionProvider";
import { LocaleSynchronizer } from "@/components/LocaleSynchronizer";
import { ThemeSynchronizer } from "@/components/ThemeSynchronizer";
import { WorkspaceShell } from "@/components/WorkspaceShell";
import DatasetsPage from "@/pages/DatasetsPage";
import DatasetStudioPage from "@/pages/DatasetStudioPage";
import HomePage from "@/pages/HomePage";
import LoginPage from "@/pages/LoginPage";
import RootRedirectPage from "@/pages/RootRedirectPage";
import SettingsPage from "@/pages/SettingsPage";
import TeamDetailPage from "@/pages/TeamDetailPage";
import TeamsIndexPage from "@/pages/TeamsIndexPage";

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
        <Routes>
          <Route path="/" element={<RootRedirectPage />} />
          <Route path="/login" element={<LoginPage />} />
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
      </AppSessionProvider>
    </>
  );
}
