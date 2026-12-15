import type { EpisodeSummary } from "@/types/rovon";

export function getEpisodeIdAfterDeletion(
  episodes: readonly Pick<EpisodeSummary, "id" | "is_deleted">[],
  deletedEpisodeId: string,
): string | null {
  const deletedIndex = episodes.findIndex((episode) => episode.id === deletedEpisodeId);
  if (deletedIndex < 0) return null;

  const nextActive = episodes
    .slice(deletedIndex + 1)
    .find((episode) => episode.id !== deletedEpisodeId && !episode.is_deleted);
  if (nextActive) return nextActive.id;

  const previousActive = episodes
    .slice(0, deletedIndex)
    .reverse()
    .find((episode) => episode.id !== deletedEpisodeId && !episode.is_deleted);
  return previousActive?.id ?? null;
}
