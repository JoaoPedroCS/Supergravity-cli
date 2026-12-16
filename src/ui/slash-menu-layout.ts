import { fitLayout } from "./fit-layout.js";
import { cellWidth, truncateCells } from "./text-layout.js";

export const MAX_VISIBLE_SUGGESTIONS = 8;

const MENU_HORIZONTAL_CHROME = 4;
const ROW_PREFIX_WIDTH = 2;
export const COLUMN_GAP = "  ";
const MIN_DESC_COL_WIDTH = 10;
const MIN_NAME_CAP_WIDTH = 8;
const MIN_AVAILABLE_ROW_WIDTH = 20;

export interface SlashMenuCommandLike {
  name: string;
  hint?: string;
}

export interface SlashMenuWidths {
  availableRowWidth: number;
  nameColWidth: number;
  descColWidth: number;
}

export function formatSlashCommandLabel(cmd: SlashMenuCommandLike): string {
  return cmd.hint ? `/${cmd.name} <${cmd.hint}>` : `/${cmd.name}`;
}

export function truncateText(text: string, maxWidth: number): string {
  return truncateCells(text, maxWidth);
}

export function padRight(text: string, width: number): string {
  const len = cellWidth(text);
  return len >= width ? text : `${text}${" ".repeat(width - len)}`;
}

export function computeDropdownWidths(labels: readonly string[], terminalColumns: number): SlashMenuWidths {
  const safeCols = Number.isFinite(terminalColumns) && terminalColumns > 0 ? terminalColumns : 80;
  const availableRowWidth = Math.max(MIN_AVAILABLE_ROW_WIDTH, safeCols - MENU_HORIZONTAL_CHROME);
  const maxNameLength = labels.reduce((max, label) => Math.max(max, cellWidth(label)), 0);
  const nameCap = Math.max(MIN_NAME_CAP_WIDTH, Math.floor(safeCols * 0.3));
  const nameColWidth = Math.min(maxNameLength, nameCap);
  const descColWidth = Math.max(
    MIN_DESC_COL_WIDTH,
    availableRowWidth - ROW_PREFIX_WIDTH - nameColWidth - COLUMN_GAP.length,
  );

  return {
    availableRowWidth,
    nameColWidth,
    descColWidth,
  };
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function formatSingleLineDescription(description: string, width: number): string {
  return truncateText(collapseWhitespace(description), width);
}

export function adjustScrollWindow(
  prevWindowStart: number,
  activeIndex: number,
  totalItems: number,
  maxVisible: number = MAX_VISIBLE_SUGGESTIONS,
): number {
  if (totalItems <= maxVisible || totalItems <= 0) {
    return 0;
  }
  const maxStart = totalItems - maxVisible;
  let start = Math.max(0, Math.min(prevWindowStart, maxStart));
  if (activeIndex < start) {
    start = activeIndex;
  } else if (activeIndex >= start + maxVisible) {
    start = activeIndex - maxVisible + 1;
  }
  return Math.max(0, Math.min(start, maxStart));
}

export interface PickerChromeLayout {
  showBorder: boolean;
  showTitle: boolean;
  showListSpacer: boolean;
  showFooterSpacer: boolean;
  showFooter: boolean;
  combineIndicators: boolean;
  showIndicators: boolean;
  maxVisibleItems: number;
}

function pickWindowCapacity(
  itemCount: number,
  budget: number,
  baseChrome: number,
  flags: Omit<PickerChromeLayout, "maxVisibleItems">,
): PickerChromeLayout {
  const unwindowedCap = Math.max(1, budget - baseChrome);
  if (itemCount <= unwindowedCap) {
    return { ...flags, maxVisibleItems: unwindowedCap };
  }
  return { ...flags, maxVisibleItems: Math.max(1, budget - baseChrome - 2) };
}

export function resolvePickerChromeLayout(options: {
  itemCount: number;
  fallbackMaxVisible: number;
  maxHeightRows?: number;
  hasFooter?: boolean;
}): PickerChromeLayout {
  const { itemCount, fallbackMaxVisible, maxHeightRows, hasFooter = false } = options;
  const fallback = Number.isFinite(fallbackMaxVisible)
    ? Math.max(1, Math.floor(fallbackMaxVisible))
    : MAX_VISIBLE_SUGGESTIONS;
  if (maxHeightRows === undefined || !Number.isFinite(maxHeightRows)) {
    return {
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: hasFooter,
      showFooter: hasFooter,
      combineIndicators: false,
      showIndicators: true,
      maxVisibleItems: fallback,
    };
  }

  const budget = Math.max(1, Math.floor(maxHeightRows));
  const footerRows = hasFooter ? 1 : 0;

  type ChromeFlags = Omit<PickerChromeLayout, "maxVisibleItems">;
  interface ChromeCandidate {
    flags: ChromeFlags;
    chromeRows: number;
    minListRows: number;
    combinedIndicators: boolean;
  }

  const full: ChromeCandidate = {
    flags: {
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: hasFooter,
      showFooter: hasFooter,
      combineIndicators: false,
      showIndicators: true,
    },
    chromeRows: 4 + (hasFooter ? 2 : 0),
    minListRows: 3,
    combinedIndicators: false,
  };
  const noSpacers: ChromeCandidate = {
    ...full,
    flags: {
      ...full.flags,
      showListSpacer: false,
      showFooterSpacer: false,
    },
    chromeRows: 3 + footerRows,
  };
  const borderless: ChromeCandidate = {
    ...noSpacers,
    flags: { ...noSpacers.flags, showBorder: false },
    chromeRows: 1 + footerRows,
  };
  const combined: ChromeCandidate = {
    ...borderless,
    minListRows: 2,
    combinedIndicators: true,
  };

  const chosen = fitLayout(
    [full, noSpacers, borderless, combined],
    (candidate) => candidate.chromeRows + candidate.minListRows,
    budget,
  );
  if (chosen.chromeRows + chosen.minListRows <= budget) {
    if (!chosen.combinedIndicators) {
      return pickWindowCapacity(itemCount, budget, chosen.chromeRows, chosen.flags);
    }
    const unwindowedCap = budget - chosen.chromeRows;
    const needsWindow = itemCount > unwindowedCap;
    return {
      ...chosen.flags,
      combineIndicators: needsWindow,
      showIndicators: needsWindow,
      maxVisibleItems: needsWindow ? Math.max(1, unwindowedCap - 1) : unwindowedCap,
    };
  }

  if (budget === 3 && hasFooter) {
    const needsWindow = itemCount > 2;
    return {
      showBorder: false,
      showTitle: false,
      showListSpacer: false,
      showFooterSpacer: false,
      showFooter: true,
      combineIndicators: needsWindow,
      showIndicators: needsWindow,
      maxVisibleItems: needsWindow ? 1 : 2,
    };
  }
  if (budget === 2) {
    return {
      showBorder: false,
      showTitle: !hasFooter,
      showListSpacer: false,
      showFooterSpacer: false,
      showFooter: hasFooter,
      combineIndicators: false,
      showIndicators: false,
      maxVisibleItems: 1,
    };
  }
  return {
    showBorder: false,
    showTitle: false,
    showListSpacer: false,
    showFooterSpacer: false,
    showFooter: false,
    combineIndicators: false,
    showIndicators: false,
    maxVisibleItems: 1,
  };
}
