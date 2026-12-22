const HF_DATASET_URL_PREFIX = /^https?:\/\/(?:www\.)?huggingface\.co\/datasets\//i;
const HF_REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Normalize user input (either `owner/dataset` or a full Hugging Face dataset URL)
 * into a clean `owner/dataset` repository ID.
 */
export function normalizeHfRepoId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "";
  }
  if (HF_DATASET_URL_PREFIX.test(trimmed)) {
    const stripped = trimmed.replace(HF_DATASET_URL_PREFIX, "").split(/[?#]/, 1)[0] ?? "";
    const parts = stripped.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`;
    }
    return stripped;
  }
  return trimmed.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
}

/** Validate that a repository ID follows the safe `owner/dataset` format. */
export function isValidHfRepoId(repoId: string): boolean {
  const cleaned = repoId.trim();
  if (!cleaned || cleaned.includes("://") || cleaned.includes("..")) {
    return false;
  }
  const parts = cleaned.split("/");
  if (parts.length !== 2) {
    return false;
  }
  const [owner, name] = parts;
  return HF_REPO_SEGMENT.test(owner) && HF_REPO_SEGMENT.test(name);
}

/** Build a safe HTTPS link to a Hugging Face dataset repository (optionally pinned to a revision). */
export function buildHfDatasetUrl(repoId: string, revision?: string | null): string {
  const normalized = normalizeHfRepoId(repoId);
  if (!isValidHfRepoId(normalized)) {
    return "https://huggingface.co/datasets";
  }
  const [owner, name] = normalized.split("/");
  const base = `https://huggingface.co/datasets/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const rev = revision?.trim();
  if (!rev) {
    return base;
  }
  return `${base}/tree/${encodeURIComponent(rev)}`;
}
