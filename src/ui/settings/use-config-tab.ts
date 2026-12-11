import { useMemo, useRef, useState } from "react";
import type { Key } from "ink";
import { VALID_EFFORT_LEVELS } from "../../domain/models.js";
import { parseAutoCompactOverride } from "../../store/auto-compact.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import {
  CHAT_DETAIL_CYCLE,
  resolveOrchestratorConfig,
  type LocalConfig,
  type LocalConfigPatch,
} from "../../store/local-config.js";
import { isSgrMouseSequence } from "../terminal.js";
import { useWindowedList } from "../use-windowed-list.js";
import {
  buildConfigRows,
  type ConfigCatalog,
  EFFORT_CYCLE,
  FILE_ICON_CYCLE,
  resolveConfigListLayout,
  type ConfigListLayout,
  type ConfigSettingRow,
} from "./ConfigTab.js";

function sanitizePrintableInput(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, "");
}

export interface ConfigTabCallbacks {
  onUpdateConfig: (patch: LocalConfigPatch) => void;
  onOpenDefaultModelPicker?: () => void;
  onClose: () => void;
}

export interface ConfigTabInputContext {
  switchTab: (delta: -1 | 1) => void;
  onClose: () => void;
}

export interface ConfigTabState {
  rows: ConfigSettingRow[];
  selectedIndex: number;
  windowStart: number;
  searchQuery: string;
  searchFocused: boolean;
  editingAutoCompact: boolean;
  editBuffer: string;
  editError: string | null;
  listLayout: ConfigListLayout;
  /** Clear search and inline-edit state (used when switching tabs). */
  reset: () => void;
  /** Handle one keypress while the Config tab is active. */
  handleInput: (input: string, key: Key, ctx: ConfigTabInputContext) => void;
}

/**
 * Search, navigation and inline auto-compact editor state for the Config tab.
 */
export function useConfigTab({
  localConfig,
  launchAutoCompact,
  contentBudget,
  catalog,
  onUpdateConfig,
  onOpenDefaultModelPicker,
  onClose,
  isActive = true,
}: ConfigTabCallbacks & {
  localConfig: LocalConfig;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  contentBudget: number | null;
  catalog: ConfigCatalog;
  isActive?: boolean;
}): ConfigTabState {
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [editingAutoCompact, setEditingAutoCompact] = useState(false);
  const [resetGeneration, setResetGeneration] = useState(0);
  const [editBuffer, setEditBuffer] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  // Refs track live values synchronously so several keys delivered in the same
  // tick (e.g. a double Esc) each see the transition made by the previous key.
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const searchFocusedRef = useRef(searchFocused);
  searchFocusedRef.current = searchFocused;
  const editingAutoCompactRef = useRef(editingAutoCompact);
  editingAutoCompactRef.current = editingAutoCompact;
  const editBufferRef = useRef(editBuffer);
  editBufferRef.current = editBuffer;

  const allConfigRows = useMemo(
    () => buildConfigRows(localConfig, launchAutoCompact, catalog),
    [localConfig, launchAutoCompact, catalog],
  );
  const filteredConfigRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return allConfigRows;
    return allConfigRows.filter(
      (row) =>
        row.label.toLowerCase().includes(q) ||
        row.searchText.toLowerCase().includes(q),
    );
  }, [allConfigRows, searchQuery]);

  const listLayout = resolveConfigListLayout({
    rowCount: filteredConfigRows.length,
    editingAutoCompact,
    editError,
    searchQueryLength: searchQuery.length,
    searchFocused,
    contentBudget,
  });
  const configWindowCap = listLayout.windowCap;

  const reset = (): void => {
    searchQueryRef.current = "";
    searchFocusedRef.current = false;
    editingAutoCompactRef.current = false;
    setResetGeneration((generation) => generation + 1);
    setSearchQuery("");
    setSearchFocused(false);
    setEditingAutoCompact(false);
    setEditError(null);
  };

  const closeEditor = (): void => {
    editingAutoCompactRef.current = false;
    setEditingAutoCompact(false);
    setEditError(null);
  };

  const setBuffer = (next: string): void => {
    editBufferRef.current = next;
    setEditBuffer(next);
    setEditError(null);
  };

  const handleCancel = (): void => {
    if (editingAutoCompactRef.current) {
      closeEditor();
    } else if (searchQueryRef.current.length > 0) {
      searchQueryRef.current = "";
      searchFocusedRef.current = false;
      setSearchQuery("");
      setSearchFocused(false);
    } else if (searchFocusedRef.current) {
      searchFocusedRef.current = false;
      setSearchFocused(false);
    } else {
      onClose();
    }
  };

  const activateConfigRow = (row: ConfigSettingRow): void => {
    switch (row.id) {
      case "quota":
        onUpdateConfig({ quotaEnabled: !localConfig.quotaEnabled });
        break;
      case "notifications":
        onUpdateConfig({ notifications: localConfig.notifications === false });
        break;
      case "motion":
        onUpdateConfig({ reducedMotion: localConfig.reducedMotion !== true });
        break;
      case "model": {
        if (onOpenDefaultModelPicker && catalog.models.length > 0) {
          onOpenDefaultModelPicker();
          break;
        }
        const cycle = [undefined, ...catalog.models.map((m) => m.modelId)];
        if (cycle.length > 1) {
          const i = cycle.indexOf(localConfig.defaultModel);
          onUpdateConfig({
            defaultModel: cycle[i >= 0 ? (i + 1) % cycle.length : 1],
            defaultRole: undefined,
          });
        }
        break;
      }
      case "mode": {
        if (catalog.modes.length > 0) {
          const i = catalog.modes.findIndex((m) => m.id === localConfig.defaultMode);
          onUpdateConfig({
            defaultMode: catalog.modes[(i + 1) % catalog.modes.length]!.id,
          });
        }
        break;
      }
      case "effort": {
        const currentIdx = EFFORT_CYCLE.indexOf(localConfig.defaultEffort);
        const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % EFFORT_CYCLE.length : 1;
        onUpdateConfig({ defaultEffort: EFFORT_CYCLE[nextIdx] });
        break;
      }
      case "header":
        onUpdateConfig({ stickyHeader: !localConfig.stickyHeader });
        break;
      case "headersize":
        onUpdateConfig({
          headerSize: localConfig.headerSize === "small" ? "full" : "small",
        });
        break;
      case "fileicons": {
        const i = FILE_ICON_CYCLE.indexOf(localConfig.fileIcons);
        onUpdateConfig({
          fileIcons: FILE_ICON_CYCLE[(i + 1) % FILE_ICON_CYCLE.length]!,
        });
        break;
      }
      case "chatdetail": {
        const i = CHAT_DETAIL_CYCLE.indexOf(localConfig.chatDetail);
        onUpdateConfig({
          chatDetail: CHAT_DETAIL_CYCLE[(i + 1) % CHAT_DETAIL_CYCLE.length]!,
        });
        break;
      }
      case "autocompact":
        editingAutoCompactRef.current = true;
        setBuffer(localConfig.autoCompactOverride ?? "");
        setEditingAutoCompact(true);
        break;
      case "orchestrator": {
        const orch = resolveOrchestratorConfig(localConfig);
        onUpdateConfig({ orchestrator: { enabled: !orch.enabled } });
        break;
      }
      case "orchestrator_max_parallel": {
        const orch = resolveOrchestratorConfig(localConfig);
        const next = orch.maxParallel >= 8 ? 1 : orch.maxParallel + 1;
        onUpdateConfig({ orchestrator: { maxParallel: next } });
        break;
      }
      case "orchestrator_builder_effort": {
        const orch = resolveOrchestratorConfig(localConfig);
        const current = orch.builder.effort ?? "medium";
        const i = VALID_EFFORT_LEVELS.indexOf(current);
        const next = VALID_EFFORT_LEVELS[(i + 1) % VALID_EFFORT_LEVELS.length]!;
        onUpdateConfig({ orchestrator: { builder: { effort: next } } });
        break;
      }
      case "orchestrator_keepalive": {
        const orch = resolveOrchestratorConfig(localConfig);
        onUpdateConfig({
          orchestrator: {
            plannerCacheKeepalive: {
              enabled: !orch.plannerCacheKeepalive.enabled,
              onlyWhileBuildersActive: true,
            },
          },
        });
        break;
      }
    }
  };

  const handleInput = (
    input: string,
    key: Key,
    { switchTab }: ConfigTabInputContext,
  ): void => {
    // 1. Inline Auto-compact threshold editor precedence
    if (editingAutoCompactRef.current) {
      if (key.escape) {
        closeEditor();
        return;
      }
      if (key.return) {
        const trimmed = editBufferRef.current.trim();
        if (trimmed === "" || trimmed.toLowerCase() === "default") {
          onUpdateConfig({ autoCompactOverride: undefined });
          closeEditor();
          return;
        }
        const parsed = parseAutoCompactOverride(trimmed);
        if (!parsed) {
          setEditError(
            "Invalid threshold. Use tokens (300000, 300K, 0.5M), %, or default.",
          );
          return;
        }
        onUpdateConfig({ autoCompactOverride: parsed.normalized });
        closeEditor();
        return;
      }
      if (key.backspace) {
        setBuffer(editBufferRef.current.slice(0, -1));
        return;
      }
      if (
        key.ctrl ||
        key.meta ||
        key.leftArrow ||
        key.rightArrow ||
        key.upArrow ||
        key.downArrow ||
        key.tab ||
        key.delete ||
        !input ||
        input.startsWith("\u001b") ||
        isSgrMouseSequence(input)
      ) {
        return;
      }
      const clean = sanitizePrintableInput(input);
      if (clean.length > 0) {
        setBuffer(editBufferRef.current + clean);
      }
      return;
    }

    // 2. Config tab interaction & search precedence. Tab leaves the tab only when no
    // search text would be lost.
    if (key.tab) {
      if (searchQueryRef.current.length === 0 && !searchFocusedRef.current) {
        switchTab(key.shift ? -1 : 1);
      }
      return;
    }
    if (key.escape || key.upArrow || key.downArrow || key.return) {
      windowed.handleKey(input, key);
      return;
    }

    if ((key.leftArrow || key.rightArrow) && searchQueryRef.current.length === 0) {
      switchTab(key.leftArrow ? -1 : 1);
      return;
    }

    if (input === " " && searchQueryRef.current.length === 0) {
      const selected = filteredConfigRows[windowed.currentIndex()];
      if (selected) {
        activateConfigRow(selected);
      }
      return;
    }

    if (key.backspace) {
      if (searchQueryRef.current.length > 0) {
        searchQueryRef.current = searchQueryRef.current.slice(0, -1);
        setSearchQuery((prev) => prev.slice(0, -1));
      } else {
        searchFocusedRef.current = false;
        setSearchFocused(false);
      }
      return;
    }

    if (
      key.ctrl ||
      key.meta ||
      key.delete ||
      key.leftArrow ||
      key.rightArrow ||
      !input ||
      input.startsWith("\u001b") ||
      isSgrMouseSequence(input)
    ) {
      return;
    }

    let clean = sanitizePrintableInput(input);
    if (clean.length === 0) return;
    if (searchQueryRef.current.length === 0 && !searchFocusedRef.current && clean.startsWith("/")) {
      searchFocusedRef.current = true;
      setSearchFocused(true);
      clean = clean.slice(1);
      if (clean.length === 0) return;
    }
    if (searchQueryRef.current.length === 0 && clean === " ") {
      return;
    }
    searchFocusedRef.current = true;
    searchQueryRef.current += clean;
    setSearchFocused(true);
    setSearchQuery((prev) => prev + clean);
  };

  const windowed = useWindowedList({
    itemCount: filteredConfigRows.length,
    maxVisible: configWindowCap,
    initialIndex: 0,
    enabled: isActive,
    listen: false,
    resetKey: `${searchQuery}:${resetGeneration}`,
    onSelect: (index) => {
      const row = filteredConfigRows[index];
      if (row) activateConfigRow(row);
    },
    onCancel: handleCancel,
  });

  return {
    rows: filteredConfigRows,
    selectedIndex: windowed.selectedIndex,
    windowStart: windowed.windowStart,
    searchQuery,
    searchFocused,
    editingAutoCompact,
    editBuffer,
    editError,
    listLayout,
    reset,
    handleInput,
  };
}
