import { useCallback, useEffect, useRef, useState } from "react";
import { onStateWriteError } from "../../store/state-file.js";
import { stripTerminalControls } from "../../util/terminal-text.js";
import type { BannerMessage } from "../ErrorBanner.js";
import type { InternalErrorChannel } from "./internal-errors.js";
import { useInternalErrors } from "./use-internal-errors.js";

const STATUS_NOTICE_DURATION_MS = 2000;

export interface AppNotices {
  banner: BannerMessage | null;
  setBannerError: (message: string | null) => void;
  statusNotice: string | null;
  showStatusNotice: (message: string) => void;
}

export function useAppNotices(
  startupWarning: string | undefined,
  internalErrors: InternalErrorChannel | undefined,
): AppNotices {
  const [banner, setBanner] = useState<BannerMessage | null>(
    startupWarning ? { text: startupWarning, tone: "warning" } : null,
  );
  const setBannerError = useCallback(
    (message: string | null) =>
      setBanner(message === null ? null : { text: stripTerminalControls(message), tone: "error" }),
    [],
  );

  useInternalErrors(internalErrors, setBannerError);
  useEffect(
    () =>
      onStateWriteError((message) =>
        setBanner((shown) => ({
          text: stripTerminalControls(shown ? `${shown.text} · ${message}` : message),
          tone: "warning",
        })),
      ),
    [],
  );

  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const statusNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (statusNoticeTimerRef.current) {
        clearTimeout(statusNoticeTimerRef.current);
      }
    };
  }, []);

  const showStatusNotice = useCallback((message: string) => {
    if (statusNoticeTimerRef.current) {
      clearTimeout(statusNoticeTimerRef.current);
    }
    setStatusNotice(message);
    const timer = setTimeout(() => {
      statusNoticeTimerRef.current = null;
      if (mountedRef.current) {
        setStatusNotice(null);
      }
    }, STATUS_NOTICE_DURATION_MS);
    timer.unref?.();
    statusNoticeTimerRef.current = timer;
  }, []);

  return { banner, setBannerError, statusNotice, showStatusNotice };
}
