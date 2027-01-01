import { useCallback, useEffect, useRef, useState } from "react";
import type { AbsolutePath, SessionId } from "../../domain/ids.js";
import type { LocalHistoryStore } from "../../store/local-history.js";
import type { SessionStore } from "../../store/session-store.js";
import type { PromptAttachments, PromptImage } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import { createAndActivateSession, type NewSessionDefaults } from "../new-session.js";
import type { DraftSnapshot } from "../prompt-editing.js";
import { type ParsedSlashCommand, parseSlashCommand } from "../slash-commands.js";
import { recordPromptHistory } from "./use-prompt-submission.js";

export const SLASH_DRAFT_HINT = "Slash commands run inside a session";

export interface AgentsDraftDeps {
  client: AcpClientLike;
  store: SessionStore;
  launchFolder: AbsolutePath;
  defaults: NewSessionDefaults | null;
  closeOverlay: () => void;
  onError: (message: string) => void;
  restorePrompt: (sessionId: SessionId, text: string, images?: PromptImage[], snapshot?: DraftSnapshot) => void;
  readDraft?: () => DraftSnapshot | null;
  clearDraft?: (submittedDraft?: DraftSnapshot | null) => void;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  localHistoryStore?: LocalHistoryStore | undefined;
  onHistoryRecorded?: (() => void) | undefined;
}

export function useAgentsDraft(deps: AgentsDraftDeps): {
  draft: string;
  hint: string | null;
  setDraft: (draft: string) => void;
  submit: (text: string, attachments?: PromptAttachments) => Promise<boolean>;
} {
  const [draft, setDraftState] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  }, [deps]);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setDraft = useCallback((next: string) => {
    setDraftState(next);
  }, []);

  const submit = useCallback(async (text: string, attachments?: PromptAttachments): Promise<boolean> => {
    const submittedDraft = depsRef.current.readDraft ? depsRef.current.readDraft() : undefined;
    const slash = parseSlashCommand(text);
    if (slash && attachments?.images?.length) {
      depsRef.current.onError("Images can't be attached to slash commands.");
      return false;
    }
    if (slash) {
      if (depsRef.current.onSessionlessSlash?.(slash) === "handled") {
        depsRef.current.clearDraft?.(submittedDraft);
        if (mountedRef.current) {
          setDraftState("");
          setHint(null);
        }
        return true;
      }
      setHint(SLASH_DRAFT_HINT);
      return false;
    }
    if (busyRef.current) {
      return false;
    }
    busyRef.current = true;
    const d = depsRef.current;
    let sessionId: SessionId;
    const warning: { message: string | null } = { message: null };
    try {
      sessionId = await createAndActivateSession(d.client, d.store, d.launchFolder, d.defaults, (message) => {
        warning.message = message;
      });
    } catch (error) {
      busyRef.current = false;
      d.onError(`Failed to create session: ${errorMessage(error)}`);
      return false;
    }
    busyRef.current = false;
    d.clearDraft?.(submittedDraft);
    // closeOverlay clears the banner, so the defaults warning is shown after it.
    d.closeOverlay();
    if (warning.message) {
      d.onError(warning.message);
    }
    if (mountedRef.current) {
      setDraftState("");
      setHint(null);
    }
    recordPromptHistory(
      d.localHistoryStore,
      text,
      d.store.getSession(sessionId)?.cwd || d.launchFolder,
      d.onHistoryRecorded,
    );
    try {
      await d.client.sendPrompt(sessionId, text, attachments);
    } catch (error) {
      d.restorePrompt(sessionId, attachments?.displayText ?? text, attachments?.images, submittedDraft ?? undefined);
      d.onError(`Failed to send prompt: ${errorMessage(error)}`);
    }
    return true;
  }, []);

  return { draft, hint, setDraft, submit };
}
