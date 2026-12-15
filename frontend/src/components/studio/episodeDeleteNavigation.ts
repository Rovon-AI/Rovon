import type { EpisodeSummary } from "@/types/rovon";

function findNeighborActiveEpisode(
  episodes: readonly Pick<EpisodeSummary, "id" | "is_deleted">[],
  anchorEpisodeId: string,
  excludedIds: ReadonlySet<string>,
): string | null {
  const anchorIndex = episodes.findIndex((episode) => episode.id === anchorEpisodeId);
  if (anchorIndex < 0) return null;

  const isEligible = (episode: Pick<EpisodeSummary, "id" | "is_deleted">) =>
    !excludedIds.has(episode.id) && !episode.is_deleted;

  const nextActive = episodes.slice(anchorIndex + 1).find(isEligible);
  if (nextActive) return nextActive.id;

  const previousActive = episodes.slice(0, anchorIndex).reverse().find(isEligible);
  return previousActive?.id ?? null;
}

export function getEpisodeIdAfterDeletion(
  episodes: readonly Pick<EpisodeSummary, "id" | "is_deleted">[],
  deletedEpisodeId: string,
): string | null {
  return findNeighborActiveEpisode(episodes, deletedEpisodeId, new Set([deletedEpisodeId]));
}

export function getEpisodeIdAfterBulkDeletion(
  episodes: readonly Pick<EpisodeSummary, "id" | "is_deleted">[],
  selectedEpisodeId: string,
  deletedEpisodeIds: ReadonlySet<string>,
): string | null {
  if (!selectedEpisodeId || !deletedEpisodeIds.has(selectedEpisodeId)) return null;
  return findNeighborActiveEpisode(episodes, selectedEpisodeId, deletedEpisodeIds);
}
