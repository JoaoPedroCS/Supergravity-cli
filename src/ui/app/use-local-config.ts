import { useCallback, useState } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import { isValidEffortLevel, type EffortLevel } from "../../domain/models.js";
import type {
  ChatDetail,
  FileIconMode,
  HeaderSize,
  LocalConfig,
  LocalConfigStore,
} from "../../store/local-config.js";
import { errorMessage } from "../../util/guards.js";

function normalizeConfigState(
  raw: Partial<LocalConfig> | undefined,
  fallbackQuotaEnabled: boolean = true,
): LocalConfig {
  return {
    quotaEnabled:
      typeof raw?.quotaEnabled === "boolean" ? raw.quotaEnabled : fallbackQuotaEnabled,
    stickyHeader:
      typeof raw?.stickyHeader === "boolean" ? raw.stickyHeader : true,
    headerSize: raw?.headerSize ?? "full",
    fileIcons: raw?.fileIcons ?? "unicode",
    chatDetail: raw?.chatDetail ?? "detailed",
    ...(raw?.defaultModel !== undefined ? { defaultModel: raw.defaultModel } : {}),
    defaultMode: raw?.defaultMode ?? "auto",
    ...(raw?.defaultEffort !== undefined ? { defaultEffort: raw.defaultEffort } : {}),
    ...(raw?.autoCompactOverride !== undefined
      ? { autoCompactOverride: raw.autoCompactOverride }
      : {}),
  };
}

export interface LocalConfigActions {
  localConfig: LocalConfig;
  toggleQuota(enabled: boolean): void;
  refreshQuota(): void;
  changeDefaultModel(modelId: string | undefined): void;
  changeDefaultMode(modeId: string): void;
  changeDefaultEffort(effort: EffortLevel | undefined): void;
  changeStickyHeader(sticky: boolean): void;
  changeHeaderSize(size: HeaderSize): void;
  changeAutoCompactOverride(override: string | undefined): void;
  changeFileIcons(mode: FileIconMode): void;
  changeChatDetail(detail: ChatDetail): void;
  /** Persists the effort picked with "save as default" when a config store exists. */
  saveDefaultEffortFromPicker(level: string): void;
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
  const [localConfig, setLocalConfig] = useState<LocalConfig>(() =>
    normalizeConfigState(
      localConfigStore?.get(),
      quotaManager?.getState().enabled ?? true,
    ),
  );

  const toggleQuota = useCallback(
    (enabled: boolean) => {
      try {
        if (quotaManager) {
          quotaManager.setEnabled(enabled);
          setLocalConfig((prev) =>
            localConfigStore
              ? {
                  ...normalizeConfigState(localConfigStore.get(), enabled),
                  quotaEnabled: enabled,
                }
              : { ...prev, quotaEnabled: enabled },
          );
        } else if (localConfigStore) {
          const next = localConfigStore.setQuotaEnabled(enabled);
          setLocalConfig({
            ...normalizeConfigState(next, enabled),
            quotaEnabled: enabled,
          });
        } else {
          setLocalConfig((prev) => ({ ...prev, quotaEnabled: enabled }));
        }
      } catch (error) {
        setBannerError(`Failed to save quota setting: ${errorMessage(error)}`);
      }
    },
    [quotaManager, localConfigStore, setBannerError],
  );

  const refreshQuota = useCallback(() => {
    void quotaManager?.refresh({ force: true }).catch(() => {});
  }, [quotaManager]);

  const changeDefaultModel = useCallback(
    (modelId: string | undefined) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setDefaultModel(modelId);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => {
            if (modelId === undefined) {
              const { defaultModel: _omitted, ...rest } = prev;
              return rest;
            }
            return { ...prev, defaultModel: modelId };
          });
        }
      } catch (error) {
        setBannerError(`Failed to save default model: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeDefaultMode = useCallback(
    (modeId: string) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setDefaultMode(modeId);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else if (modeId) {
          setLocalConfig((prev) => ({ ...prev, defaultMode: modeId }));
        }
      } catch (error) {
        setBannerError(`Failed to save default mode: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeDefaultEffort = useCallback(
    (effort: EffortLevel | undefined) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setDefaultEffort(effort);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => {
            if (effort === undefined) {
              const { defaultEffort: _omitted, ...rest } = prev;
              return rest;
            }
            return { ...prev, defaultEffort: effort };
          });
        }
      } catch (error) {
        setBannerError(`Failed to save default effort: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeStickyHeader = useCallback(
    (sticky: boolean) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setStickyHeader(sticky);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => ({ ...prev, stickyHeader: sticky }));
        }
      } catch (error) {
        setBannerError(`Failed to save header setting: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeHeaderSize = useCallback(
    (size: HeaderSize) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setHeaderSize(size);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => ({ ...prev, headerSize: size }));
        }
      } catch (error) {
        setBannerError(`Failed to save header size: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeAutoCompactOverride = useCallback(
    (override: string | undefined) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setAutoCompactOverride(override);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => {
            if (override === undefined) {
              const { autoCompactOverride: _omitted, ...rest } = prev;
              return rest;
            }
            return { ...prev, autoCompactOverride: override };
          });
        }
      } catch (error) {
        setBannerError(
          `Failed to save auto-compact threshold: ${errorMessage(error)}`,
        );
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeFileIcons = useCallback(
    (mode: FileIconMode) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setFileIcons(mode);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => ({ ...prev, fileIcons: mode }));
        }
      } catch (error) {
        setBannerError(`Failed to save file icons setting: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const changeChatDetail = useCallback(
    (detail: ChatDetail) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setChatDetail(detail);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => ({ ...prev, chatDetail: detail }));
        }
      } catch (error) {
        setBannerError(`Failed to save chat view: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, setBannerError],
  );

  const quotaEnabled = localConfig.quotaEnabled;
  const saveDefaultEffortFromPicker = useCallback(
    (level: string) => {
      if (!localConfigStore || !isValidEffortLevel(level)) {
        return;
      }
      try {
        const next = localConfigStore.setDefaultEffort(level);
        setLocalConfig(normalizeConfigState(next, quotaEnabled));
      } catch (error) {
        setBannerError(`Failed to save default effort: ${errorMessage(error)}`);
      }
    },
    [localConfigStore, quotaEnabled, setBannerError],
  );

  return {
    localConfig,
    toggleQuota,
    refreshQuota,
    changeDefaultModel,
    changeDefaultMode,
    changeDefaultEffort,
    changeStickyHeader,
    changeHeaderSize,
    changeAutoCompactOverride,
    changeFileIcons,
    changeChatDetail,
    saveDefaultEffortFromPicker,
  };
}
