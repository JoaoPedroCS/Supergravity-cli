import { useEffect } from "react";
import type { InternalErrorChannel } from "./internal-errors.js";

export function formatInternalErrorBanner(messages: readonly string[]): string {
  return `Internal error: ${messages.join(" · ")} · sessions keep running; /restart if something looks stuck`;
}

export function useInternalErrors(
  channel: InternalErrorChannel | undefined,
  setBannerError: (message: string | null) => void,
): void {
  useEffect(() => {
    if (!channel) return undefined;
    return channel.subscribe((messages) => setBannerError(formatInternalErrorBanner(messages)));
  }, [channel, setBannerError]);
}
