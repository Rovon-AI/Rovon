import { AlertCircle, Loader2, Users } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { TeamActivityTab } from "@/components/teams/TeamActivityTab";
import { TeamDatasetsTab } from "@/components/teams/TeamDatasetsTab";
import { TeamGeneralTab } from "@/components/teams/TeamGeneralTab";
import { TeamMembersTab } from "@/components/teams/TeamMembersTab";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  addTeamMember,
  createTeam,
  deleteDataset,
  deleteTeam,
  fetchDatasets,
  fetchTeamDetail,
  moveDatasetToTeam,
  removeTeamMember,
  transferTeamOwnership,
  updateTeam,
  updateTeamMember,
  updateTeamSettings,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import type {
  AssignableTeamRole,
  DatasetSummary,
  TeamDetailResponse,
} from "@/types/rovon";

type TeamTabValue = "members" | "datasets" | "activity" | "general";

export default function TeamDetailPage() {
  const params = useParams<{ teamId: string }>();
  const navigate = useNavigate();
  const { messages } = useLocale();
  const { authSession, teams, selectTeam, refreshTeams } = useAppSession();

  const teamId = params.teamId ?? "";

  const [activeTab, setActiveTab] = useState<TeamTabValue>("members");
  const [detail, setDetail] = useState<TeamDetailResponse | null>(null);
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");

  const loadTeamData = useCallback(async () => {
    if (!teamId) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setErrorMessage("");
    try {
      const [teamDetail, teamDatasets] = await Promise.all([
        fetchTeamDetail(teamId),
        fetchDatasets(teamId),
      ]);
      setDetail(teamDetail);
      setDatasets(teamDatasets);
    } catch (err) {
      setDetail(null);
      setDatasets([]);
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, [teamId]);

  useEffect(() => {
    void loadTeamData();
  }, [loadTeamData]);

  const runMutation = async (fn: () => Promise<void>) => {
    setIsBusy(true);
    setErrorMessage("");
    try {
      await fn();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-xs text-zinc-500 dark:text-neutral-400">
        <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
        <span>Loading...</span>
      </div>
    );
  }

  if (!detail || !authSession) {
    return (
      <div className="flex h-64 flex-col items-center justify-center px-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 dark:border-neutral-800 dark:bg-neutral-900">
          <Users className="h-4 w-4 text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
        </div>
        <p className="text-sm font-medium text-zinc-900 dark:text-neutral-100">
          {messages.teamsPage.notFound}
        </p>
        {errorMessage && <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">{errorMessage}</p>}
      </div>
    );
  }

  const team = detail.team;
  const members = detail.members;
  const t = messages.team;

  return (
    <div className="flex h-full flex-col">
      {/* High-contrast team header */}
      <div className="border-b border-neutral-200 bg-white px-6 py-5 sm:px-8 dark:border-neutral-800 dark:bg-neutral-950">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="truncate text-2xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
                {team.name}
              </h1>
              {team.is_personal && (
                <Badge
                  variant="outline"
                  className="rounded border-neutral-300 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
                >
                  {t.personalTag}
                </Badge>
              )}
              {team.is_default && (
                <Badge
                  variant="outline"
                  className="rounded border-neutral-300 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
                >
                  {t.defaultTag}
                </Badge>
              )}
              <Badge
                variant="outline"
                className="rounded border-blue-200 bg-blue-50 px-2 py-0.5 font-mono text-xs font-semibold text-[#0a4c95] dark:border-blue-800/80 dark:bg-blue-950/60 dark:text-blue-300"
              >
                {team.my_role}
              </Badge>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-xs font-medium text-neutral-600 tabular-nums dark:text-neutral-400">
              <span>{members.length} members</span>
              <span className="text-neutral-300 dark:text-neutral-700">·</span>
              <span>{datasets.length} datasets</span>
              <span className="text-neutral-300 dark:text-neutral-700">·</span>
              <span className="truncate text-neutral-500 dark:text-neutral-500">{team.id}</span>
            </div>
          </div>
        </div>
      </div>

      {errorMessage && (
        <div className="flex items-center gap-2 border-b border-rose-200 bg-rose-50 px-6 py-3 text-sm font-medium text-rose-800 sm:px-8 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.75} />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* 4-tab layout: sharp underline-style tab bar */}
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as TeamTabValue)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="border-b border-neutral-200 bg-white px-6 sm:px-8 dark:border-neutral-800 dark:bg-neutral-950">
          <TabsList className="h-11 gap-5 rounded-none bg-transparent p-0">
            <TabsTrigger
              value="members"
              className="h-11 rounded-none border-b-2 border-transparent px-1 text-sm font-semibold text-neutral-500 shadow-none data-[active]:border-[#0a4c95] data-[active]:bg-transparent data-[active]:text-neutral-950 data-[active]:shadow-none dark:text-neutral-400 dark:data-[active]:border-blue-500 dark:data-[active]:text-neutral-50"
            >
              {formatMessage(messages.teamsPage.tabMembers, { count: members.length })}
            </TabsTrigger>
            <TabsTrigger
              value="datasets"
              className="h-11 rounded-none border-b-2 border-transparent px-1 text-sm font-semibold text-neutral-500 shadow-none data-[active]:border-[#0a4c95] data-[active]:bg-transparent data-[active]:text-neutral-950 data-[active]:shadow-none dark:text-neutral-400 dark:data-[active]:border-blue-500 dark:data-[active]:text-neutral-50"
            >
              {formatMessage(messages.teamsPage.tabDatasets, { count: datasets.length })}
            </TabsTrigger>
            <TabsTrigger
              value="activity"
              className="h-11 gap-1.5 rounded-none border-b-2 border-transparent px-1 text-sm font-semibold text-neutral-500 shadow-none data-[active]:border-[#0a4c95] data-[active]:bg-transparent data-[active]:text-neutral-950 data-[active]:shadow-none dark:text-neutral-400 dark:data-[active]:border-blue-500 dark:data-[active]:text-neutral-50"
            >
              <span>{messages.teamsPage.tabActivity}</span>
              <UnimplementedBadge compact />
            </TabsTrigger>
            <TabsTrigger
              value="general"
              className="h-11 rounded-none border-b-2 border-transparent px-1 text-sm font-semibold text-neutral-500 shadow-none data-[active]:border-[#0a4c95] data-[active]:bg-transparent data-[active]:text-neutral-950 data-[active]:shadow-none dark:text-neutral-400 dark:data-[active]:border-blue-500 dark:data-[active]:text-neutral-50"
            >
              {messages.teamsPage.tabGeneral}
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 sm:px-8">
          <TabsContent value="members" className="mt-0">
            <TeamMembersTab
              team={team}
              members={members}
              currentUserId={authSession.user.id}
              isBusy={isBusy}
              onAddMember={async (username, role) => {
                await runMutation(async () => {
                  await addTeamMember(team.id, { username, role });
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
              onUpdateMember={async (userId, role: AssignableTeamRole, customPermissions) => {
                await runMutation(async () => {
                  await updateTeamMember(team.id, userId, {
                    role,
                    custom_permissions: customPermissions,
                  });
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
              onRemoveMember={async (userId) => {
                await runMutation(async () => {
                  await removeTeamMember(team.id, userId);
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
            />
          </TabsContent>

          <TabsContent value="datasets" className="mt-0">
            <TeamDatasetsTab
              team={team}
              allTeams={teams}
              members={members}
              datasets={datasets}
              isBusy={isBusy}
              onBulkMove={async (datasetIds, targetTeamId) => {
                await runMutation(async () => {
                  for (const dsId of datasetIds) {
                    await moveDatasetToTeam(dsId, targetTeamId);
                  }
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
              onBulkDelete={async (datasetIds) => {
                await runMutation(async () => {
                  for (const dsId of datasetIds) {
                    await deleteDataset(dsId, true);
                  }
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
            />
          </TabsContent>

          <TabsContent value="activity" className="mt-0">
            <TeamActivityTab />
          </TabsContent>

          <TabsContent value="general" className="mt-0">
            <TeamGeneralTab
              team={team}
              members={members}
              datasetCount={datasets.length}
              currentUserId={authSession.user.id}
              isBusy={isBusy}
              onRenameTeam={async (newName) => {
                await runMutation(async () => {
                  await updateTeam(team.id, newName);
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
              onUpdateAutoLock={async (enabled) => {
                await runMutation(async () => {
                  await updateTeamSettings(team.id, { episode_auto_lock: enabled });
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
              onCreateTeam={async (name) => {
                await runMutation(async () => {
                  const created = await createTeam(name);
                  await refreshTeams(created.id);
                  selectTeam(created.id);
                  navigate(`/teams/${encodeURIComponent(created.id)}`);
                });
              }}
              onTransferOwnership={async (targetUserId) => {
                await runMutation(async () => {
                  await transferTeamOwnership(team.id, targetUserId);
                  await Promise.all([loadTeamData(), refreshTeams(team.id)]);
                });
              }}
              onLeaveTeam={async () => {
                await runMutation(async () => {
                  await removeTeamMember(team.id, authSession.user.id);
                  const nextTeams = await refreshTeams();
                  const fallback = nextTeams.find((item) => item.is_personal) ?? nextTeams[0];
                  if (fallback) {
                    selectTeam(fallback.id);
                    navigate(`/teams/${encodeURIComponent(fallback.id)}`, { replace: true });
                  } else {
                    navigate("/home", { replace: true });
                  }
                });
              }}
              onDeleteTeam={async () => {
                await runMutation(async () => {
                  await deleteTeam(team.id);
                  const nextTeams = await refreshTeams();
                  const fallback = nextTeams.find((item) => item.is_personal) ?? nextTeams[0];
                  if (fallback) {
                    selectTeam(fallback.id);
                    navigate(`/teams/${encodeURIComponent(fallback.id)}`, { replace: true });
                  } else {
                    navigate("/home", { replace: true });
                  }
                });
              }}
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
