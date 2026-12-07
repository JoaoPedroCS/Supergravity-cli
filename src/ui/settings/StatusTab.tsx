import React from "react";
import { Box, Text } from "ink";
import {
  getFirstUserPrompt,
  resolveSessionDisplayTitle,
} from "../../store/session-title.js";
import type { SessionState, SessionStatus } from "../../types/acp.js";
import { collapseWhitespace } from "../slash-menu-layout.js";

const STATUS_LABELS: Record<SessionStatus, string> = {
  idle: "Idle",
  thinking: "Thinking...",
  working: "Working...",
  waiting_approval: "Needs Approval",
  waiting_input: "Needs Input",
  done: "Done",
  interrupted: "Interrupted",
  error: "Error",
};

export function StatusTabView({
  session,
  overrideTitle,
  workspaceRoot,
  appVersion,
  agyVersion,
  contentBudget,
}: {
  session: SessionState;
  overrideTitle?: string;
  workspaceRoot: string;
  appVersion?: string;
  agyVersion?: string;
  contentBudget: number | null;
}): React.JSX.Element {
  const displayTitle = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: getFirstUserPrompt(session.entries),
    overrideTitle,
  });
  const modelName =
    collapseWhitespace(
      session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
        (session.modelId || "default"),
    ) || "default";
  const effortName =
    collapseWhitespace(
      session.availableThoughtLevels.find((t) => t.value === session.thoughtLevel)
        ?.name ?? (session.thoughtLevel || "fixed"),
    ) || "fixed";
  const modeName =
    collapseWhitespace(
      session.availableModes.find((m) => m.id === session.modeId)?.name ??
        (session.modeId || "default"),
    ) || "default";

  const appVerText = appVersion
    ? appVersion.startsWith("v")
      ? appVersion
      : `v${appVersion}`
    : "unknown";
  const agyVerText = agyVersion ?? "unknown";
  const statusLabel = STATUS_LABELS[session.status];
  const agyStatusText =
    session.status === "error"
      ? session.errorMessage
        ? `error (${collapseWhitespace(session.errorMessage)})`
        : "error"
      : `connected · ${statusLabel}`;
  const cwdText = session.cwd || workspaceRoot;
  const extraDirs = session.additionalDirectories ?? [];

  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  let lines: string[];
  if (contentBudget !== null && contentBudget <= 4) {
    lines = [
      `App: Supergravity ${appVerText} · agy: ${agyVerText} (${agyStatusText})`,
      `Session: ${displayTitle.text} (${session.sessionId}) · CWD: ${cwdText}`,
      `Model: ${modelName} · Effort: ${effortName} · Mode: ${modeName}`,
    ].slice(0, contentBudget);
  } else if (contentBudget === 5) {
    lines = [
      `App: Supergravity ${appVerText} · agy: ${agyVerText} (${agyStatusText})`,
      `Session: ${displayTitle.text} (${session.sessionId})`,
      `CWD: ${cwdText}`,
      `Model: ${modelName} · Effort: ${effortName}`,
      `Mode: ${modeName}`,
    ];
  } else {
    lines = [
      `App: Supergravity ${appVerText}`,
      `agy: ${agyVerText} (${agyStatusText})`,
      `Session: ${displayTitle.text} (${session.sessionId})`,
      `CWD: ${cwdText}`,
      `Model: ${modelName} · Effort: ${effortName}`,
      `Mode: ${modeName}`,
      ...(extraDirs.length > 0 && (contentBudget === null || contentBudget >= 7)
        ? [`Extra folders: ${extraDirs.join(", ")}`]
        : []),
    ];
  }

  return (
    <Box flexDirection="column" overflow="hidden">
      {lines.map((line, idx) => (
        <Text key={idx} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  );
}
