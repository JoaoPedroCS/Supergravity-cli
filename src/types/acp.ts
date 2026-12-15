import type { CollapsedDiffOp } from "../util/diff.js";
import type { CheckoutInfo } from "../acp/git-checkout.js";

export type SessionStatus =
  "idle" | "thinking" | "working" | "waiting_approval" | "waiting_input" | "done" | "interrupted" | "error";

export type MascotState = "idle" | "thinking" | "working" | "waiting_approval" | "waiting_input" | "done" | "error";

export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface SessionUsageTotals {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

export interface ContextUsage {
  used: number;
  size: number;
}

export interface AskQuestionItem {
  question: string;
  options: string[];
  is_multi_select?: boolean;
}

export type ToolCallStatus = "in_progress" | "pending" | "completed" | "failed" | "answered";

export type ToolCallKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";

export interface TaskStep {
  id?: string;
  title: string;
  description?: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped" | "cancelled";
}

export type { CollapsedDiffOp } from "../util/diff.js";

export interface ToolCallDiff {
  path: string;
  oldText: string | null;
  newText: string;
  /** Precomputed collapsed diff & counts when raw texts exceeded the memory cap. */
  precomputed?: {
    added: number;
    removed: number;
    ops: readonly CollapsedDiffOp[];
    /** Collapsed ops past the stored ones: dropped on arrival, never shown anywhere. */
    omittedOps?: number;
  };
}

export interface ToolCallRecord {
  toolCallId: string;
  name: string;
  title: string;
  status: ToolCallStatus;
  rawInput?: unknown;
  rawOutput?: unknown;
  questions?: AskQuestionItem[];
  kind?: ToolCallKind;
  summary?: string;
  locations: string[];
  exitCode?: number;
  diffPaths?: string[];
  diffs?: ToolCallDiff[];
  hasValidSteps?: boolean;
  subagent?: { role: string };
  /**
   * Text content blocks of the call (errors, results), control codes stripped, at most 4096
   * UTF-16 units. A longer text keeps its first and last 2048 units; `resultTextCut` is then
   * the offset in `resultText` where the dropped middle was.
   */
  resultText?: string;
  resultTextCut?: number;
  /** The shell command, from the newest input that carried one (`args` or `rawInput`). */
  command?: string;
  local?: true;
  /**
   * Local only: the turn ended (cancelled, failed, interrupted) while this call was unfinished.
   * Kept when a later update settles the call; the settled status then wins.
   */
  interrupted?: boolean;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

/** An image attached to a prompt, sent as an ACP `image` content block. */
export interface PromptImage {
  /** Base64-encoded image bytes. */
  data: string;
  mimeType: string;
}

/** Extra prompt content beyond the plain text. */
export interface PromptAttachments {
  images?: PromptImage[];
  /** What the transcript shows for the user turn (the input with its `[Image #N]` chips). */
  displayText?: string;
  /** Send the image blocks before the text block (the user put the image first). */
  imagesFirst?: boolean;
  /** Internal planner cache keepalive turn; hidden from the rendered transcript. */
  internalKeepalive?: boolean;
}

/** Tool-call content shown in the permission modal (ACP `toolCall.content`). */
export type PermissionContent =
  { kind: "text"; text: string } | { kind: "diff"; path: string; oldText: string | null; newText: string };

export interface PendingPermission {
  sessionId: string;
  toolCallId: string;
  /** Unique per-request identity assigned by `PermissionBroker` (disambiguates queued requests). */
  requestId?: string;
  title?: string;
  name?: string;
  rawInput?: unknown;
  content?: PermissionContent[];
  options: PermissionOption[];
  /** 1-based position of this request in the session's pending queue. */
  queuePosition?: number;
  /** Total pending permission requests queued for this session. */
  queueLength?: number;
}

export type TurnBlock =
  | { kind: "thought"; text: string; startedAt?: number; endedAt?: number }
  | { kind: "text"; text: string }
  | { kind: "tool_call"; toolCallId: string }
  | { kind: "steps"; steps: TaskStep[] };

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  toolCalls: ToolCallRecord[];
  /**
   * Timeline of assistant turn events in arrival order (merges consecutive text/thought
   * chunks). Always `[]` for user and system entries. For assistant entries, `text` is the
   * concatenation of the `text` blocks.
   */
  blocks: TurnBlock[];
  hideNumberedChoices?: boolean;
  /** Epoch milliseconds when the message was sent (user) or completed (assistant). */
  timestamp?: number;
  /** When true, omit from the rendered chat transcript (e.g. internal cache keepalive turns). */
  hidden?: boolean;
  /** System entries only: render as a failure instead of a muted notice. */
  tone?: "error";
  /**
   * A `!` command sgy ran itself: a system entry holding one execute call. Never sent to agy,
   * never matched by agy's tool updates, dropped when the transcript is rebuilt.
   */
  local?: true;
}

export interface AvailableModel {
  modelId: string;
  name: string;
  description?: string | null;
}

export interface AvailableMode {
  id: string;
  name: string;
  description?: string | null;
}

export interface AvailableThoughtLevel {
  value: string;
  name: string;
  description?: string | null;
}

export interface AvailableCommand {
  name: string;
  description: string;
  input?: {
    hint: string;
  } | null;
}

export interface SessionMetadata {
  modelId: string;
  availableModels: AvailableModel[];
  modeId: string;
  availableModes: AvailableMode[];
  thoughtLevel: string;
  availableThoughtLevels: AvailableThoughtLevel[];
  /** Per-model supported thought levels derived from ACP `models` and `configOptions`. */
  modelThoughtLevels?: Record<string, string[]>;
}

/**
 * How far a Planner's `delegate_task` bridge got with agy: the session request carried the
 * shim (attached), the shim authenticated (connected), agy called `tools/list` (listed).
 */
export type OrchestratorLink = "attached" | "connected" | "listed";

export type BackgroundTaskStatus = "queued" | "running" | "completed" | "error" | "cancelled" | "escalated";

/**
 * Runtime-only summary of a background Builder task owned by a Planner session.
 * Published to `SessionState.backgroundTasks` so UI components can display active work
 * and completion state without polling the orchestrator.
 */
export interface BackgroundTaskSummary {
  taskId: string;
  parentSessionId: string;
  status: BackgroundTaskStatus;
  /** Short sanitized preview of the delegated task. */
  taskPreview: string;
  childSessionId?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  /** Short sanitized terminal error or last_error, when present. */
  error?: string;
}

export interface SessionState extends SessionMetadata {
  sessionId: string;
  cwd: string;
  /** Extra folders attached with `/add-dir`; passed on load, resume, fork and recovery. */
  additionalDirectories: string[];
  title?: string;
  /** Cached text of the first non-whitespace user prompt in `entries`. */
  firstPrompt?: string;
  status: SessionStatus;
  availableCommands: AvailableCommand[];
  entries: TranscriptEntry[];
  activeTurn: TranscriptEntry | null;
  /** Live task checklist (agy `update_steps` / ACP `plan`); replaced on every update. */
  taskSteps: TaskStep[] | null;
  pendingPermission: PendingPermission | null;
  /** Normalized stopReason of the most recently completed turn (`undefined` while running or after interrupt/error). */
  lastStopReason?: string;
  turnUsage: TurnUsage | null;
  sessionUsage?: SessionUsageTotals;
  contextUsage: ContextUsage | null;
  errorMessage?: string;
  role?: "planner" | "builder";
  parentSessionId?: string;
  lastActivityAt?: number;
  /** Runtime only, never persisted: set by the orchestrator for attached Planners. */
  orchestratorLink?: OrchestratorLink;
  /** Runtime only, never persisted: background Builder tasks owned by this Planner. */
  backgroundTasks?: readonly BackgroundTaskSummary[];
  /** Runtime only, never persisted: an unfinished escape held back from the active turn's last chunk. */
  heldEscape?: HeldEscape;
}

export interface HeldEscape {
  turnId: string;
  kind: "text" | "thought" | "user";
  tail: string;
}

export type SessionBadge = "Working" | "Needs Approval" | "Needs Input" | "Idle" | "Interrupted" | "Error";

export interface BadgeSummary {
  sessionId: string;
  title?: string;
  overrideTitle?: string;
  firstPrompt?: string;
  cwd: string;
  /** The folder's checkout, once looked up (Agents view only; never persisted). */
  checkout?: CheckoutInfo;
  status: SessionStatus;
  badge: SessionBadge;
  isActive: boolean;
  role?: "planner" | "builder";
  parentSessionId?: string;
}
