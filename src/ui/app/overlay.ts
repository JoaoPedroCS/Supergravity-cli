import type { CopyTarget } from "../copy-targets.js";
import type { SettingsTab } from "../SettingsModal.js";
import type { PickerKind } from "../slash-commands.js";
import type { ToolViewTarget } from "../tool-call-view.js";

/**
 * The single overlay that can be open over the chat. Opening one replaces whatever
 * was open before, so overlays are mutually exclusive by construction.
 */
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
  | { kind: "sessions"; focus: "open" | "resume"; resumeFilter?: string }
  | { kind: "tool_view"; target: ToolViewTarget }
  | { kind: "diff" };

/** Every open overlay takes over input: the prompt is disabled and Ctrl+C must not clear its draft. */
export function isBlockingOverlay(overlay: Overlay | null): boolean {
  return overlay !== null;
}
