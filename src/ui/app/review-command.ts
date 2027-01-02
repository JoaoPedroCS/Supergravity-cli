import { openRepository, readWorkingTreeStatus, readRefDiffStatus } from "../../git/working-tree.js";
import { errorMessage } from "../../util/guards.js";
import { showControls, stripTerminalControls } from "../../util/terminal-text.js";
import type { SlashContext, SlashHandler } from "./slash-dispatch.js";

async function upstreamBase(folder: string) {
  const repo = await openRepository(folder, 5000);
  if ("kind" in repo) throw Error(repo.kind === "error" ? repo.message : "Not a Git repository");
  const result = await repo.git(["merge-base", "HEAD", "@{upstream}"], 1024);
  if (!result.ok) throw Error("Cannot find a merge base with the configured upstream");
  return result.stdout.toString().trim();
}

export async function reviewPrompt(folder: string, scope: string) {
  const base = scope === "base" ? await upstreamBase(folder) : null;
  const status = base
    ? await readRefDiffStatus(folder, base)
    : await readWorkingTreeStatus(folder, undefined, scope === "staged" ? "staged" : undefined);
  if (status.kind !== "repo") throw Error(status.kind === "error" ? status.message : "Not a Git repository");
  if (status.countsError) throw Error(status.countsError);
  const paths = new Set<string>();
  let omitted = status.omitted;
  for (const file of status.files) {
    if (file.notUtf8) {
      omitted++;
      continue;
    }
    paths.add(file.origPath ? showControls(file.origPath) + " → " + showControls(file.path) : showControls(file.path));
  }
  if (!paths.size) throw Error(omitted ? "No readable paths in this partial list" : `No ${scope} changes to review`);
  const selected = [...paths].slice(0, 100);
  omitted += paths.size - selected.length;
  const description = base
    ? "local changes since upstream merge base " + base
    : scope === "staged"
      ? "staged changes only (index)"
      : "all uncommitted changes";
  return [
    `Review ${description} for bugs and missing tests. Report findings with file and line references.`,
    ...selected.map((name) => "- " + name),
    ...(omitted ? [`${omitted} omitted`] : []),
  ].join("\n");
}

const pending = new WeakMap<SlashContext["store"], symbol>();

async function prepare(ctx: SlashContext, scope: string) {
  const { session, store } = ctx;
  const owner = session.sessionId;
  const token = Symbol();
  pending.set(store, token);
  const unsubscribe = store.subscribeActive(() => {
    if (store.getActiveSessionId() !== owner && pending.get(store) === token) pending.delete(store);
  });
  const current = () =>
    pending.get(store) === token &&
    store.getActiveSessionId() === owner &&
    !ctx.readOverlayKind?.() &&
    (ctx.isMounted?.() ?? true);
  try {
    const text = await reviewPrompt(session.cwd, scope);
    if (!current()) return;
    if (store.getAgentInfo()?.sessionCapabilities.fork) {
      const fork = await ctx.client.forkSession(owner);
      if (!current()) return;
      store.setActiveSession(fork);
      if (store.getActiveSessionId() !== fork) return;
    }
    if (!ctx.appendText?.(text)) ctx.setBannerError("Could not append the review to the prompt");
  } catch (error) {
    if (current()) ctx.setBannerError(stripTerminalControls(errorMessage(error)));
  } finally {
    unsubscribe();
    if (pending.get(store) === token) pending.delete(store);
  }
}

export const reviewHandler: SlashHandler = (ctx, args) => {
  const scope = args.trim() || "uncommitted";
  if (!["base", "staged", "uncommitted"].includes(scope)) {
    ctx.setBannerError("Usage: /review [base|staged|uncommitted]");
    return;
  }
  ctx.setBannerError(null);
  void prepare(ctx, scope);
};
