import { useMemo, useState } from "react";
import type { Key } from "ink";
import { parseAutoCompactOverride } from "../../store/auto-compact.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import type { EffortLevel } from "../../domain/models.js";
import type {
  ChatDetail,
  FileIconMode,
  HeaderSize,
  LocalConfig,
} from "../../store/local-config.js";
import { adjustScrollWindow } from "../slash-menu-layout.js";
import { isSgrMouseSequence } from "../terminal.js";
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
  onToggleQuota: (enabled: boolean) => void;
  onChangeDefaultModel: (modelId: string | undefined) => void;
  onChangeDefaultMode: (modeId: string) => void;
  onChangeDefaultEffort: (effort: EffortLevel | undefined) => void;
  onChangeStickyHeader: (sticky: boolean) => void;
  onChangeHeaderSize?: (size: HeaderSize) => void;
  onChangeFileIcons?: (mode: FileIconMode) => void;
  onChangeChatDetail?: (detail: ChatDetail) => void;
  onChangeAutoCompactOverride: (override: string | undefined) => void;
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
  onToggleQuota,
  onChangeDefaultModel,
  onChangeDefaultMode,
  onChangeDefaultEffort,
  onChangeStickyHeader,
  onChangeHeaderSize,
  onChangeFileIcons,
  onChangeChatDetail,
  onChangeAutoCompactOverride,
}: ConfigTabCallbacks & {
  localConfig: LocalConfig;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  contentBudget: number | null;
  catalog: ConfigCatalog;
}): ConfigTabState {
  const [configNav, setConfigNav] = useState<{ index: number; windowStart: number }>({
    index: 0,
    windowStart: 0,
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [editingAutoCompact, setEditingAutoCompact] = useState(false);
  const [editBuffer, setEditBuffer] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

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

  const clampedConfigIndex =
    filteredConfigRows.length > 0
      ? ((configNav.index % filteredConfigRows.length) + filteredConfigRows.length) %
        filteredConfigRows.length
      : 0;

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
    setSearchQuery("");
    setSearchFocused(false);
    setEditingAutoCompact(false);
    setEditError(null);
  };

  const activateConfigRow = (row: ConfigSettingRow): void => {
    switch (row.id) {
      case "quota":
        onToggleQuota(!localConfig.quotaEnabled);
        break;
      case "model": {
        const cycle = [undefined, ...catalog.models.map((m) => m.modelId)];
        if (cycle.length > 1) {
          const i = cycle.indexOf(localConfig.defaultModel);
          onChangeDefaultModel(cycle[i >= 0 ? (i + 1) % cycle.length : 1]);
        }
        break;
      }
      case "mode": {
        if (catalog.modes.length > 0) {
          const i = catalog.modes.findIndex((m) => m.id === localConfig.defaultMode);
          onChangeDefaultMode(catalog.modes[(i + 1) % catalog.modes.length]!.id);
        }
        break;
      }
      case "effort": {
        const currentIdx = EFFORT_CYCLE.indexOf(localConfig.defaultEffort);
        const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % EFFORT_CYCLE.length : 1;
        onChangeDefaultEffort(EFFORT_CYCLE[nextIdx]);
        break;
      }
      case "header":
        onChangeStickyHeader(!localConfig.stickyHeader);
        break;
      case "headersize":
        onChangeHeaderSize?.(
          localConfig.headerSize === "small" ? "full" : "small",
        );
        break;
      case "fileicons": {
        const i = FILE_ICON_CYCLE.indexOf(localConfig.fileIcons);
        onChangeFileIcons?.(FILE_ICON_CYCLE[(i + 1) % FILE_ICON_CYCLE.length]!);
        break;
      }
      case "chatdetail":
        onChangeChatDetail?.(
          localConfig.chatDetail === "focused" ? "detailed" : "focused",
        );
        break;
      case "autocompact":
        setEditBuffer(localConfig.autoCompactOverride ?? "");
        setEditError(null);
        setEditingAutoCompact(true);
        break;
    }
  };

  const handleInput = (
    input: string,
    key: Key,
    { switchTab, onClose }: ConfigTabInputContext,
  ): void => {
    // 1. Inline Auto-compact threshold editor precedence
    if (editingAutoCompact) {
      if (key.escape) {
        setEditingAutoCompact(false);
        setEditError(null);
        return;
      }
      if (key.return) {
        const trimmed = editBuffer.trim();
        if (trimmed === "" || trimmed.toLowerCase() === "default") {
          onChangeAutoCompactOverride(undefined);
          setEditingAutoCompact(false);
          setEditError(null);
          return;
        }
        const parsed = parseAutoCompactOverride(trimmed);
        if (!parsed) {
          setEditError(
            "Invalid threshold. Use tokens (300000, 300K, 0.5M), %, or default.",
          );
          return;
        }
        onChangeAutoCompactOverride(parsed.normalized);
        setEditingAutoCompact(false);
        setEditError(null);
        return;
      }
      if (key.backspace) {
        setEditBuffer((prev) => prev.slice(0, -1));
        setEditError(null);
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
        setEditBuffer((prev) => prev + clean);
        setEditError(null);
      }
      return;
    }

    // 2. Config tab interaction & search precedence
    if (key.escape) {
      if (searchQuery.length > 0) {
        setSearchQuery("");
        setSearchFocused(false);
        setConfigNav({ index: 0, windowStart: 0 });
      } else if (searchFocused) {
        setSearchFocused(false);
      } else {
        onClose();
      }
      return;
    }

    if ((key.leftArrow || key.rightArrow) && searchQuery.length === 0) {
      switchTab(key.leftArrow ? -1 : 1);
      return;
    }

    if (key.upArrow || key.downArrow) {
      if (filteredConfigRows.length === 0) return;
      const delta = key.upArrow ? -1 : 1;
      const len = filteredConfigRows.length;
      setConfigNav((prev) => {
        const clampedPrev = ((prev.index % len) + len) % len;
        const nextIndex = (clampedPrev + delta + len) % len;
        const currentStart = adjustScrollWindow(
          prev.windowStart,
          clampedPrev,
          len,
          configWindowCap,
        );
        return {
          index: nextIndex,
          windowStart: adjustScrollWindow(
            currentStart,
            nextIndex,
            len,
            configWindowCap,
          ),
        };
      });
      return;
    }

    if (key.return || (input === " " && searchQuery.length === 0)) {
      const selected = filteredConfigRows[clampedConfigIndex];
      if (selected) {
        activateConfigRow(selected);
      }
      return;
    }

    if (key.backspace) {
      if (searchQuery.length > 0) {
        setSearchQuery((prev) => prev.slice(0, -1));
        setConfigNav({ index: 0, windowStart: 0 });
      } else {
        setSearchFocused(false);
      }
      return;
    }

    if (
      key.ctrl ||
      key.meta ||
      key.tab ||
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
    if (searchQuery.length === 0 && !searchFocused && clean.startsWith("/")) {
      setSearchFocused(true);
      clean = clean.slice(1);
      if (clean.length === 0) return;
    }
    if (searchQuery.length === 0 && clean === " ") {
      return;
    }
    setSearchFocused(true);
    setSearchQuery((prev) => prev + clean);
    setConfigNav({ index: 0, windowStart: 0 });
  };

  return {
    rows: filteredConfigRows,
    selectedIndex: clampedConfigIndex,
    windowStart: configNav.windowStart,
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
