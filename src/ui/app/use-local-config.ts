import { useCallback, useRef, useState } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import {
  createInMemoryConfigStore,
  type LocalConfig,
  type LocalConfigPatch,
  type LocalConfigStore,
} from "../../store/local-config.js";
import { errorMessage } from "../../util/guards.js";

export interface LocalConfigActions {
  localConfig: LocalConfig;
  updateConfig(patch: LocalConfigPatch): void;
  toggleQuota(enabled: boolean): void;
  refreshQuota(): void;
}

/**
 * Local persistent preferences (`config.json`) mirrored into React state, with every
 * write failure surfaced through `setBannerError`.
 */
export function useLocalConfig({
  localConfigStore,
  quotaManager,
  setBannerError,
}: {
  localConfigStore: LocalConfigStore | undefined;
  quotaManager: QuotaManager | undefined;
  setBannerError: (message: string | null) => void;
}): LocalConfigActions {
  const fallbackStoreRef = useRef<LocalConfigStore | null>(null);
  if (!localConfigStore && !fallbackStoreRef.current) {
    fallbackStoreRef.current = createInMemoryConfigStore(
      quotaManager ? { quotaEnabled: quotaManager.getState().enabled } : {},
    );
  }
  const store = localConfigStore ?? fallbackStoreRef.current!;
  const [localConfig, setLocalConfig] = useState<LocalConfig>(() => store.get());

  const applyUpdate = useCallback(
    (patch: LocalConfigPatch, clearBanner: boolean, errorContext: string) => {
      if (clearBanner) {
        setBannerError(null);
      }
      try {
        if (patch.quotaEnabled !== undefined && quotaManager) {
          quotaManager.setEnabled(patch.quotaEnabled);
        }
        setLocalConfig(store.update(patch));
      } catch (error) {
        setBannerError(`${errorContext}: ${errorMessage(error)}`);
      }
    },
    [store, quotaManager, setBannerError],
  );

  const updateConfig = useCallback(
    (patch: LocalConfigPatch) => {
      applyUpdate(patch, true, "Failed to save setting");
    },
    [applyUpdate],
  );

  const toggleQuota = useCallback(
    (enabled: boolean) => {
      applyUpdate({ quotaEnabled: enabled }, false, "Failed to save quota setting");
    },
    [applyUpdate],
  );

  const refreshQuota = useCallback(() => {
    void quotaManager?.refresh({ force: true }).catch(() => {});
  }, [quotaManager]);

  return { localConfig, updateConfig, toggleQuota, refreshQuota };
}
