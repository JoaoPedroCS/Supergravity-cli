import { useEffect } from "react";
import type { InternalErrorChannel } from "./internal-errors.js";

/** Banner text for internal errors that the app survived. */
export function formatInternalErrorBanner(messages: readonly string[]): string {
  return `Internal error: ${messages.join(" · ")} · sessions keep running; /restart if something looks stuck`;
}

/** Show reported internal errors (unhandled rejections) as the error banner. */
export function useInternalErrors(
  channel: InternalErrorChannel | undefined,
  setBannerError: (message: string | null) => void,
): void {
  useEffect(() => {
    if (!channel) return undefined;
    return channel.subscribe((messages) => setBannerError(formatInternalErrorBanner(messages)));
  }, [channel, setBannerError]);
}
