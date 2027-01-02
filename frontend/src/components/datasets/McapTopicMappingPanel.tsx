import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { McapActionMode, McapInspectResponse } from "@/types/rovon";

export interface McapTopicMappingState {
  selectedCameras: string[];
  stateTopic: string;
  stateField: string;
  includeVelocity: boolean;
  includeEffort: boolean;
  actionMode: McapActionMode;
  actionTopic: string;
  actionField: string;
  fpsInput: string;
  robotType: string;
  defaultTask: string;
  swapBgrRgb: boolean;
}

interface McapTopicMappingPanelProps {
  inspectInfo: McapInspectResponse;
  state: McapTopicMappingState;
  disabled: boolean;
  onChange: (patch: Partial<McapTopicMappingState>) => void;
}

export function McapTopicMappingPanel({
  inspectInfo,
  state,
  disabled,
  onChange,
}: McapTopicMappingPanelProps) {
  const { messages } = useLocale();
  const c = messages.importModal.mcap;
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const cameraTopics = inspectInfo.topics.filter((t) => t.category === "camera");
  const vectorTopics = inspectInfo.topics.filter((t) => t.category === "vector");
  const unsupportedTopics = inspectInfo.topics.filter((t) => t.category === "unsupported");

  const selectedStateMeta = vectorTopics.find((t) => t.topic === state.stateTopic) ?? null;
  const selectedActionMeta = vectorTopics.find((t) => t.topic === state.actionTopic) ?? null;
  const isStateJointState = selectedStateMeta?.schema_name === "sensor_msgs/msg/JointState";

  const toggleCamera = (topic: string) => {
    const exists = state.selectedCameras.includes(topic);
    onChange({
      selectedCameras: exists
        ? state.selectedCameras.filter((item) => item !== topic)
        : [...state.selectedCameras, topic],
    });
  };

  return (
    <div className="space-y-3 rounded-md border border-slate-200 bg-slate-50/60 p-3 dark:border-neutral-800 dark:bg-neutral-950/60">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-slate-700 dark:text-neutral-200">
          {c.mappingTitle}
        </span>
        {inspectInfo.duration_s !== null && (
          <span className="text-[10px] text-slate-500 dark:text-neutral-400">
            {inspectInfo.duration_s.toFixed(2)}s
            {inspectInfo.message_count !== null ? ` · ${inspectInfo.message_count} msgs` : ""}
          </span>
        )}
      </div>

      {cameraTopics.length === 0 && vectorTopics.length === 0 ? (
        <p className="text-[11px] text-amber-700 dark:text-amber-300">{c.noTopicsFound}</p>
      ) : (
        <>
          <div className="space-y-1">
            <span className="text-[11px] font-medium text-slate-600 dark:text-neutral-300">
              {c.camerasLabel}
            </span>
            {cameraTopics.length === 0 ? (
              <p className="text-[11px] text-slate-400 dark:text-neutral-500">
                {c.noCamerasFound}
              </p>
            ) : (
              <div className="max-h-28 space-y-1 overflow-y-auto pr-1">
                {cameraTopics.map((cam) => {
                  const checked = state.selectedCameras.includes(cam.topic);
                  return (
                    <label
                      key={cam.topic}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] dark:border-neutral-800 dark:bg-neutral-900"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleCamera(cam.topic)}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                        />
                        <span className="truncate font-mono text-slate-800 dark:text-neutral-100">
                          {cam.topic}
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] text-slate-400 dark:text-neutral-500">
                        {cam.schema_name.split("/").pop()}
                        {cam.estimated_hz ? ` · ${cam.estimated_hz} Hz` : ""}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <label
                htmlFor="rovon-mcap-state-topic"
                className="text-[11px] font-medium text-slate-600 dark:text-neutral-300"
              >
                {c.stateLabel}
              </label>
              <select
                id="rovon-mcap-state-topic"
                value={state.stateTopic}
                disabled={disabled}
                onChange={(e) => {
                  const nextTopic = e.target.value;
                  const meta = vectorTopics.find((t) => t.topic === nextTopic);
                  onChange({
                    stateTopic: nextTopic,
                    stateField: meta?.supported_fields[0] ?? "",
                    includeVelocity: false,
                    includeEffort: false,
                  });
                }}
                className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 font-mono text-[11px] text-slate-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              >
                <option value="">{c.stateNoneOption}</option>
                {vectorTopics.map((v) => (
                  <option key={v.topic} value={v.topic}>
                    {v.topic} ({v.schema_name.split("/").pop()})
                  </option>
                ))}
              </select>
            </div>

            {selectedStateMeta && selectedStateMeta.supported_fields.length > 1 ? (
              <div className="space-y-1">
                <label
                  htmlFor="rovon-mcap-state-field"
                  className="text-[11px] font-medium text-slate-600 dark:text-neutral-300"
                >
                  {c.fieldLabel}
                </label>
                <select
                  id="rovon-mcap-state-field"
                  value={state.stateField}
                  disabled={disabled}
                  onChange={(e) => onChange({ stateField: e.target.value })}
                  className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 font-mono text-[11px] text-slate-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
                >
                  {selectedStateMeta.supported_fields.map((field) => (
                    <option key={field} value={field}>
                      {field}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="space-y-1">
                <label
                  htmlFor="rovon-mcap-fps"
                  className="text-[11px] font-medium text-slate-600 dark:text-neutral-300"
                >
                  {c.fpsLabel}
                </label>
                <Input
                  id="rovon-mcap-fps"
                  type="number"
                  min={1}
                  max={1000}
                  step="any"
                  value={state.fpsInput}
                  disabled={disabled}
                  onChange={(e) => onChange({ fpsInput: e.target.value })}
                  className="h-8 bg-white text-xs dark:bg-neutral-900"
                />
              </div>
            )}
          </div>

          {selectedStateMeta && selectedStateMeta.supported_fields.length > 1 && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="rovon-mcap-fps"
                  className="text-[11px] font-medium text-slate-600 dark:text-neutral-300"
                >
                  {c.fpsLabel}
                </label>
                <Input
                  id="rovon-mcap-fps"
                  type="number"
                  min={1}
                  max={1000}
                  step="any"
                  value={state.fpsInput}
                  disabled={disabled}
                  onChange={(e) => onChange({ fpsInput: e.target.value })}
                  className="h-8 bg-white text-xs dark:bg-neutral-900"
                />
              </div>
              {isStateJointState && (
                <div className="flex flex-col justify-end gap-1 pb-0.5 text-[11px] text-slate-600 dark:text-neutral-300">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={state.includeVelocity}
                      disabled={disabled}
                      onChange={(e) => onChange({ includeVelocity: e.target.checked })}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                    />
                    <span>{c.includeVelocityLabel}</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={state.includeEffort}
                      disabled={disabled}
                      onChange={(e) => onChange({ includeEffort: e.target.checked })}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                    />
                    <span>{c.includeEffortLabel}</span>
                  </label>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-slate-600 dark:text-neutral-300">
              {c.actionModeLabel}
            </span>
            <div className="grid grid-cols-3 gap-1 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-neutral-700 dark:bg-neutral-900">
              {(
                [
                  ["topic", c.actionModeTopic],
                  ["none", c.actionModeNone],
                  ["shift_state", c.actionModeShiftState],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange({ actionMode: mode })}
                  className={`cursor-pointer rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                    state.actionMode === mode
                      ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                      : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {state.actionMode === "topic" && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <select
                  aria-label={c.actionTopicLabel}
                  value={state.actionTopic}
                  disabled={disabled}
                  onChange={(e) => {
                    const nextTopic = e.target.value;
                    const meta = vectorTopics.find((t) => t.topic === nextTopic);
                    onChange({
                      actionTopic: nextTopic,
                      actionField: meta?.supported_fields[0] ?? "",
                    });
                  }}
                  className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 font-mono text-[11px] text-slate-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
                >
                  <option value="">{c.actionNoneOption}</option>
                  {vectorTopics.map((v) => (
                    <option key={v.topic} value={v.topic}>
                      {v.topic} ({v.schema_name.split("/").pop()})
                    </option>
                  ))}
                </select>
                {selectedActionMeta && selectedActionMeta.supported_fields.length > 1 && (
                  <select
                    aria-label={`${c.actionTopicLabel} ${c.fieldLabel}`}
                    value={state.actionField}
                    disabled={disabled}
                    onChange={(e) => onChange({ actionField: e.target.value })}
                    className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 font-mono text-[11px] text-slate-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
                  >
                    {selectedActionMeta.supported_fields.map((field) => (
                      <option key={field} value={field}>
                        {field}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>

          <p className="text-[10px] text-slate-500 dark:text-neutral-400">{c.zohHint}</p>
        </>
      )}

      {unsupportedTopics.length > 0 && (
        <p className="truncate text-[10px] text-slate-400 dark:text-neutral-500">
          {formatMessage(c.skippedTopicsLabel, {
            count: unsupportedTopics.length,
            topics: unsupportedTopics.map((t) => t.topic).join(", "),
          })}
        </p>
      )}

      <div className="border-t border-slate-200/80 pt-2 dark:border-neutral-800">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="flex cursor-pointer items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-100"
        >
          {advancedOpen ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
          <span>{c.advancedToggle}</span>
        </button>

        {advancedOpen && (
          <div className="mt-2 space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="rovon-mcap-robot-type"
                  className="text-[11px] font-medium text-slate-600 dark:text-neutral-300"
                >
                  {c.robotTypeLabel}
                </label>
                <Input
                  id="rovon-mcap-robot-type"
                  value={state.robotType}
                  disabled={disabled}
                  placeholder={c.robotTypePlaceholder}
                  onChange={(e) => onChange({ robotType: e.target.value })}
                  className="h-8 bg-white text-xs dark:bg-neutral-900"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="rovon-mcap-default-task"
                  className="text-[11px] font-medium text-slate-600 dark:text-neutral-300"
                >
                  {c.defaultTaskLabel}
                </label>
                <Input
                  id="rovon-mcap-default-task"
                  value={state.defaultTask}
                  disabled={disabled}
                  placeholder={c.defaultTaskPlaceholder}
                  onChange={(e) => onChange({ defaultTask: e.target.value })}
                  className="h-8 bg-white text-xs dark:bg-neutral-900"
                />
              </div>
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-[11px] text-slate-600 dark:text-neutral-300">
              <input
                type="checkbox"
                checked={state.swapBgrRgb}
                disabled={disabled}
                onChange={(e) => onChange({ swapBgrRgb: e.target.checked })}
                className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
              />
              <span>
                <span className="font-medium">{c.swapBgrLabel}</span>
                <span className="block text-[10px] text-slate-400 dark:text-neutral-500">
                  {c.swapBgrHint}
                </span>
              </span>
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
