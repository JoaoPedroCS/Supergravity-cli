import type { CollapsedDiffOp } from "../util/diff.js";
import type { CheckoutInfo } from "../acp/git-checkout.js";
import type { AbsolutePath, BuilderSessionId, PlannerSessionId, SessionId, TaskId } from "../domain/ids.js";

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
  pathTruncated?: true;
  oldText: string | null;
  newText: string;
  rawDigests?: { before: string | null; after: string };
  precomputed?: {
    added: number;
    removed: number;
    ops: readonly CollapsedDiffOp[];
    omittedOps?: number;
  };
}

export interface ToolCallRecord {
  startedAt?: number;
  toolCallId: string;
  name: string;
  title: string;
  status: ToolCallStatus;
  rawInput?: unknown;
  rawInputOmitted?: true;
  rawOutput?: unknown;
  questions?: AskQuestionItem[];
  steps?: TaskStep[];
  kind?: ToolCallKind;
  summary?: string;
  locations: string[];
  exitCode?: number;
  diffPaths?: string[];
  diffPathsTruncated?: true;
  diffs?: ToolCallDiff[];
  hasValidSteps?: boolean;
  subagent?: { role: string };
  subagentHints?: { role?: string; action?: string };
  outputText?: string;
  outputTextCut?: number;
  resultText?: string;
  resultTextCut?: number;
  command?: string;
  commandCut?: number;
  local?: true;
  interrupted?: boolean;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface PromptImage {
  data: string;
  mimeType: string;
}

export interface PromptAttachments {
  images?: PromptImage[];
  displayText?: string;
  imagesFirst?: boolean;
  internalKeepalive?: boolean;
}

export type PermissionContent =
  { kind: "text"; text: string } | { kind: "diff"; path: string; oldText: string | null; newText: string };

export interface PendingPermission {
  sessionId: SessionId;
  toolCallId: string;
  requestId?: string;
  title?: string;
  name?: string;
  rawInput?: unknown;
  content?: PermissionContent[];
  options: PermissionOption[];
  queuePosition?: number;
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
  blocks: TurnBlock[];
  hideNumberedChoices?: boolean;
  timestamp?: number;
  hidden?: boolean;
  tone?: "error";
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
  modelThoughtLevels?: Record<string, string[]>;
}

export type OrchestratorLink = "attached" | "connected" | "listed";

export type BackgroundTaskStatus = "queued" | "running" | "completed" | "error" | "cancelled" | "escalated";

export interface BackgroundTaskSummary {
  taskId: TaskId;
  parentSessionId: PlannerSessionId;
  status: BackgroundTaskStatus;
  taskPreview: string;
  childSessionId?: BuilderSessionId;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

export interface SessionState extends SessionMetadata {
  sessionId: SessionId;
  cwd: AbsolutePath;
  additionalDirectories: AbsolutePath[];
  title?: string;
  firstPrompt?: string;
  status: SessionStatus;
  availableCommands: AvailableCommand[];
  entries: TranscriptEntry[];
  activeTurn: TranscriptEntry | null;
  taskSteps: TaskStep[] | null;
  pendingPermission: PendingPermission | null;
  lastStopReason?: string;
  turnUsage: TurnUsage | null;
  sessionUsage?: SessionUsageTotals;
  contextUsage: ContextUsage | null;
  errorMessage?: string;
  role?: "planner" | "builder";
  parentSessionId?: SessionId;
  lastActivityAt?: number;
  orchestratorLink?: OrchestratorLink;
  backgroundTasks?: readonly BackgroundTaskSummary[];
  heldEscape?: HeldEscape;
}

export interface HeldEscape {
  turnId: string;
  kind: "text" | "thought" | "user";
  tail: string;
}

export type SessionBadge = "Working" | "Needs Approval" | "Needs Input" | "Idle" | "Interrupted" | "Error";

export interface BadgeSummary {
  sessionId: SessionId;
  title?: string;
  overrideTitle?: string;
  firstPrompt?: string;
  cwd: AbsolutePath;
  checkout?: CheckoutInfo;
  status: SessionStatus;
  badge: SessionBadge;
  isActive: boolean;
  role?: "planner" | "builder";
  parentSessionId?: SessionId;
}
