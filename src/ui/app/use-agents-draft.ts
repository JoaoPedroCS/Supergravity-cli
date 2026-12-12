import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalHistoryStore } from "../../store/local-history.js";
import type { PromptAttachments, PromptImage } from "../../types/acp.js";
import type { SessionStore } from "../../store/session-store.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import {
  createAndActivateSession,
  type NewSessionDefaults,
} from "../new-session.js";
import { parseSlashCommand, type ParsedSlashCommand } from "../slash-commands.js";
import { recordPromptHistory } from "./use-prompt-submission.js";

export const SLASH_DRAFT_HINT = "Slash commands run inside a session";

export interface AgentsDraftDeps {
  client: AcpClientLike;
  store: SessionStore;
  /** Where the draft's new session opens. */
  launchFolder: string;
  defaults: NewSessionDefaults | null;
  closeOverlay: () => void;
  onError: (message: string) => void;
  /** Put the draft back into the main prompt (used when `sendPrompt` rejects). */
  restorePrompt: (text: string, images?: PromptImage[]) => void;
  /** Route slash commands typed in the Agents draft; `"handled"` clears the draft. */
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  /** Where a sent draft is recorded, like a main-prompt submission. */
  localHistoryStore?: LocalHistoryStore | undefined;
  onHistoryRecorded?: (() => void) | undefined;
}

/**
 * Draft typed in the Agents view. Submitting starts a new session with the
 * in-memory defaults and sends the text unchanged as its first prompt.
 */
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

  // The draft bar hides the hint once the user types; a draft put back keeps it.
  const setDraft = useCallback((next: string) => {
    setDraftState(next);
  }, []);

  const submit = useCallback(async (text: string, attachments?: PromptAttachments): Promise<boolean> => {
    const slash = parseSlashCommand(text);
    if (slash && attachments?.images?.length) {
      depsRef.current.onError("Images can't be attached to slash commands.");
      return false;
    }
    if (slash) {
      if (depsRef.current.onSessionlessSlash?.(slash) === "handled") {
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
    let sessionId: string;
    const warning: { message: string | null } = { message: null };
    try {
      sessionId = await createAndActivateSession(
        d.client,
        d.store,
        d.launchFolder,
        d.defaults,
        (message) => {
          warning.message = message;
        },
      );
    } catch (error) {
      busyRef.current = false;
      d.onError(`Failed to create session: ${errorMessage(error)}`);
      return false;
    }
    busyRef.current = false;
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
      d.restorePrompt(attachments?.displayText ?? text, attachments?.images);
      d.onError(`Failed to send prompt: ${errorMessage(error)}`);
    }
    return true;
  }, []);

  return { draft, hint, setDraft, submit };
}
