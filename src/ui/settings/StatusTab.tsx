import { Box, Text } from "ink";
import React from "react";
import { type AccountTier, type AgentInfo, accountLabel } from "../../acp/agent-info.js";
import type { RemoteControlStatus } from "../../acp/remote-control.js";
import { CATALOG_VERIFIED_AGY, compareCatalog } from "../../domain/models.js";
import { getFirstUserPrompt, resolveSessionDisplayTitle } from "../../store/session-title.js";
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

export type StatusTabSession = Pick<
  SessionState,
  | "sessionId"
  | "cwd"
  | "title"
  | "firstPrompt"
  | "status"
  | "errorMessage"
  | "modelId"
  | "thoughtLevel"
  | "modeId"
  | "availableModels"
  | "availableThoughtLevels"
  | "availableModes"
  | "additionalDirectories"
  | "role"
  | "orchestratorLink"
> & {
  readonly entries?: SessionState["entries"];
};

export function StatusTabView({
  session,
  overrideTitle,
  launchFolder,
  appVersion,
  agyVersion,
  agentInfo,
  accountTier,
  loggedOut = false,
  remoteStatus,
  orchestratorText,
  contentBudget,
}: {
  session: StatusTabSession | null;
  overrideTitle?: string;
  launchFolder: string;
  appVersion?: string;
  agyVersion?: string;
  agentInfo?: AgentInfo | null;
  accountTier?: AccountTier | null;
  loggedOut?: boolean;
  remoteStatus?: RemoteControlStatus | null;
  orchestratorText?: string | null;
  contentBudget: number | null;
}): React.JSX.Element {
  const displayTitle = session
    ? resolveSessionDisplayTitle({
        sessionId: session.sessionId,
        title: session.title,
        firstPrompt: session.firstPrompt ?? (session.entries ? getFirstUserPrompt(session.entries) : undefined),
        overrideTitle,
      })
    : null;
  const sessionText = session && displayTitle ? `${displayTitle.text} (${session.sessionId})` : "no session";
  const modelName = session
    ? collapseWhitespace(
        session.availableModels.find((m) => m.modelId === session.modelId)?.name ?? (session.modelId || "default"),
      ) || "default"
    : "no session";
  const effortName = session
    ? collapseWhitespace(
        session.availableThoughtLevels.find((t) => t.value === session.thoughtLevel)?.name ??
          (session.thoughtLevel || "fixed"),
      ) || "fixed"
    : "no session";
  const modeName = session
    ? collapseWhitespace(
        session.availableModes.find((m) => m.id === session.modeId)?.name ?? (session.modeId || "default"),
      ) || "default"
    : "no session";

  const appVerText = appVersion ? (appVersion.startsWith("v") ? appVersion : `v${appVersion}`) : "unknown";
  const agyVerText = accountLabel(agyVersion) || accountLabel(agentInfo?.version) || "unknown";
  const tier = accountLabel(accountTier?.name);
  const account = loggedOut ? "Auth: logged out" : tier ? `Auth: active · Plan: ${tier}` : "Auth: active";
  const agyStatusText = !session
    ? "connected · no session"
    : session.status === "error"
      ? session.errorMessage
        ? `error (${collapseWhitespace(session.errorMessage)})`
        : "error"
      : `connected · ${STATUS_LABELS[session.status]}`;
  const cwdText = session?.cwd || launchFolder;
  const extraDirs = session?.additionalDirectories ?? [];

  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  const app = `App: Supergravity ${appVerText}`;
  const agy = `agy: ${agyVerText} (${agyStatusText})`;
  const model = `Model: ${modelName} · Effort: ${effortName}`;
  let lines: string[];
  if (contentBudget !== null && contentBudget <= 6) {
    lines = [
      `${app} · ${agy}`,
      account,
      ...(contentBudget <= 4
        ? [`Session: ${sessionText} · CWD: ${cwdText}`]
        : [`Session: ${sessionText}`, `CWD: ${cwdText}`]),
      ...(contentBudget <= 5 ? [`${model} · Mode: ${modeName}`] : [model, `Mode: ${modeName}`]),
    ].slice(0, contentBudget);
  } else {
    const spare = contentBudget === null ? Infinity : contentBudget - 7;
    type OptionalKey = "catalog" | "orch" | "extra" | "login" | "remote";
    const optional: Array<{ key: OptionalKey; text: string }> = [];
    const unknownModels = session ? compareCatalog(session.availableModels.map((m) => m.modelId)).unknown : [];
    if (unknownModels.length > 0) {
      const noun = unknownModels.length === 1 ? "model" : "models";
      const verb = unknownModels.length === 1 ? "is" : "are";
      optional.push({
        key: "catalog",
        text: `Model catalog: verified for agy ${CATALOG_VERIFIED_AGY}; ${unknownModels.length} ${noun} from this agy ${verb} unknown and shown with default colors`,
      });
    }
    if (orchestratorText) {
      optional.push({ key: "orch", text: `Orchestrator: ${orchestratorText}` });
    }
    if (extraDirs.length > 0 && (contentBudget === null || contentBudget >= 7)) {
      optional.push({ key: "extra", text: `Extra folders: ${extraDirs.join(", ")}` });
    }
    const methods = agentInfo?.authMethods ?? [];
    if (methods.length > 0) {
      optional.push({
        key: "login",
        text: `Login: available methods: ${methods.map((m) => collapseWhitespace(m.name)).join(", ")}`,
      });
    }
    if (remoteStatus) {
      const when = new Date(remoteStatus.checkedAt).toTimeString().slice(0, 8);
      const name = remoteStatus.instanceName ? ` (instance ${collapseWhitespace(remoteStatus.instanceName)})` : "";
      optional.push({ key: "remote", text: `Remote: ${remoteStatus.state}${name} · checked ${when}` });
    }
    const shown = optional.slice(0, Math.max(0, spare));
    const pick = (key: OptionalKey): string[] => shown.filter((o) => o.key === key).map((o) => o.text);
    lines = [
      app,
      agy,
      account,
      `Session: ${sessionText}`,
      `CWD: ${cwdText}`,
      model,
      `Mode: ${modeName}`,
      ...pick("catalog"),
      ...pick("orch"),
      ...pick("extra"),
      ...pick("login"),
      ...pick("remote"),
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
