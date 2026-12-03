"use client";

import { AlertCircle, FileArchive, Loader2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { importDataset } from "@/lib/api";
import type { ImportDatasetResult } from "@/types/ticklab";

interface ImportDatasetModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result: ImportDatasetResult) => void;
}

function formatFileSizeMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ImportDatasetModal({
  open,
  onOpenChange,
  onImported,
}: ImportDatasetModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [datasetName, setDatasetName] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [isUploading, setIsUploading] = useState<boolean>(false);

  const resetForm = () => {
    setSelectedFile(null);
    setDatasetName("");
    setErrorMessage("");
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (isUploading) {
      return;
    }
    if (!nextOpen) {
      resetForm();
    }
    onOpenChange(nextOpen);
  };

  const handleFileChange = (file: File | null) => {
    setErrorMessage("");
    setSelectedFile(file);
    if (file && !datasetName.trim()) {
      setDatasetName(file.name.replace(/\.zip$/i, ""));
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedFile) {
      setErrorMessage("Please select a LeRobot v3.0+ ZIP archive.");
      return;
    }

    setIsUploading(true);
    setErrorMessage("");
    try {
      const result = await importDataset(selectedFile, datasetName);
      resetForm();
      onOpenChange(false);
      onImported(result);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Import failed.");
    } finally {
      setIsUploading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="border border-slate-200 bg-white sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold text-slate-900">
            Import LeRobot Dataset (ZIP)
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-500">
            Upload a LeRobot v3.0+ archive containing{" "}
            <span className="font-mono text-slate-700">meta/info.json</span>,{" "}
            <span className="font-mono text-slate-700">meta/episodes/</span>,{" "}
            <span className="font-mono text-slate-700">data/</span>, and{" "}
            <span className="font-mono text-slate-700">videos/</span>.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-700">
              ZIP Archive
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              onChange={(event) => handleFileChange(event.target.files?.[0] ?? null)}
              className="hidden"
            />
            <button
              type="button"
              disabled={isUploading}
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full cursor-pointer items-center justify-between rounded-md border border-dashed border-slate-300 bg-slate-50 px-3 py-3 text-left transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <FileArchive className="h-4 w-4 shrink-0 text-slate-500" />
                <span className="truncate text-xs text-slate-700">
                  {selectedFile ? selectedFile.name : "Choose a .zip file..."}
                </span>
              </span>
              {selectedFile && (
                <span className="shrink-0 font-mono text-xs tabular-nums text-slate-500">
                  {formatFileSizeMb(selectedFile.size)}
                </span>
              )}
            </button>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="ticklab-import-name"
              className="block text-xs font-medium text-slate-700"
            >
              Dataset ID (optional)
            </label>
            <Input
              id="ticklab-import-name"
              type="text"
              value={datasetName}
              disabled={isUploading}
              onChange={(event) => setDatasetName(event.target.value)}
              placeholder="e.g. so101_run_01"
              className="h-8 border-slate-200 bg-slate-50 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white"
            />
          </div>

          {errorMessage && (
            <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          <DialogFooter className="border-t border-slate-100 bg-slate-50">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isUploading}
              onClick={() => handleOpenChange(false)}
              className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={isUploading || !selectedFile}
              className="bg-blue-600 text-xs text-white hover:bg-blue-700"
            >
              {isUploading ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Validating &amp; Importing...</span>
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  <span>Import Dataset</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
