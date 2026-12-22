import { demoStateStore } from "@/demo/demoStateStore";

const OBJECT_URL_REVOKE_DELAY_MS = 10_000;

export async function downloadDemoStateJson(): Promise<void> {
  await demoStateStore.ensureLoaded();
  const jsonText = demoStateStore.exportSnapshotJson();
  const blob = new Blob([jsonText], { type: "application/json" });
  const objectUrl = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = `rovon-demo-curation-${stamp}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_REVOKE_DELAY_MS);
}

export async function importDemoStateJsonFile(file: File): Promise<{ importedDatasets: number }> {
  await demoStateStore.ensureLoaded();
  const text = await file.text();
  return demoStateStore.importSnapshotJson(text);
}

export function resetDemoState(): void {
  demoStateStore.resetAll();
}
