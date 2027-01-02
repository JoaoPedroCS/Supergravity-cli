import type { CopyTarget } from "../copy-targets.js";
import type { SettingsTab } from "../SettingsModal.js";
import type { PickerKind } from "../slash-commands.js";
import type { ToolViewTarget } from "../tool-call-view.js";

export type Overlay =
  | { kind: "picker"; picker: PickerKind }
  | { kind: "default_model_picker" }
  | { kind: "copy"; targets: readonly CopyTarget[] }
  | { kind: "context" }
  | { kind: "help" }
  | { kind: "logout" }
  | { kind: "init_confirm" }
  | { kind: "restart_confirm"; activeTurnCount: number }
  | { kind: "setup"; firstLaunch: boolean }
  | { kind: "settings"; tab: SettingsTab }
  | {
      kind: "sessions";
      focus: "open" | "resume";
      resumeFilter?: string;
      startup?: import("../../engine/launch-session.js").PickerLaunch;
    }
  | { kind: "tool_view"; target: ToolViewTarget }
  | { kind: "diff"; baseRef?: string }
  | { kind: "restore" };

export type OpenedOverlay = Overlay & { readonly instanceId: number };

export function isBlockingOverlay(overlay: Overlay | null): boolean {
  return overlay !== null;
}
