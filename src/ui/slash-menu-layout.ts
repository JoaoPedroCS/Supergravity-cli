import { fitLayout } from "./fit-layout.js";

/** Maximum number of command rows shown at once in the slash menu. */
export const MAX_VISIBLE_SUGGESTIONS = 8;

/** Outer suggestion box horizontal chrome: round border (2) + paddingX={1} (2). */
const MENU_HORIZONTAL_CHROME = 4;
/** Row selection prefix width: "❯ " or "  ". */
const ROW_PREFIX_WIDTH = 2;
/** Fixed two-space gap between the name and description columns. */
export const COLUMN_GAP = "  ";
/** Minimum width reserved for the description column. */
const MIN_DESC_COL_WIDTH = 10;
/** Minimum cap on the name column width on very narrow terminals. */
const MIN_NAME_CAP_WIDTH = 8;
/** Minimum assumed inner row width on extremely narrow terminals. */
const MIN_AVAILABLE_ROW_WIDTH = 20;

export interface SlashMenuCommandLike {
  name: string;
  hint?: string;
}

export interface SlashMenuWidths {
  availableRowWidth: number;
  nameColWidth: number;
  descColWidth: number;
  descIndentWidth: number;
}

/**
 * Format the command label shown in the slash menu name column.
 */
export function formatSlashCommandLabel(cmd: SlashMenuCommandLike): string {
  return cmd.hint ? `/${cmd.name} <${cmd.hint}>` : `/${cmd.name}`;
}

/**
 * Truncate text to at most `maxWidth` codepoints, appending `"…"` if cut.
 */
export function truncateText(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return "";
  }
  const chars = Array.from(text);
  if (chars.length <= maxWidth) {
    return text;
  }
  if (maxWidth === 1) {
    return "…";
  }
  return `${chars.slice(0, maxWidth - 1).join("")}…`;
}

/**
 * Pad `text` on the right with spaces to reach `width` codepoints.
 */
export function padRight(text: string, width: number): string {
  const len = Array.from(text).length;
  return len >= width ? text : `${text}${" ".repeat(width - len)}`;
}

/**
 * Compute shared column widths for all rows of a dropdown menu from raw labels.
 */
export function computeDropdownWidths(
  labels: readonly string[],
  terminalColumns: number,
): SlashMenuWidths {
  const safeCols =
    Number.isFinite(terminalColumns) && terminalColumns > 0 ? terminalColumns : 80;
  const availableRowWidth = Math.max(
    MIN_AVAILABLE_ROW_WIDTH,
    safeCols - MENU_HORIZONTAL_CHROME,
  );
  const maxNameLength = labels.reduce((max, label) => {
    const len = Array.from(label).length;
    return Math.max(max, len);
  }, 0);
  const nameCap = Math.max(MIN_NAME_CAP_WIDTH, Math.floor(safeCols * 0.3));
  const nameColWidth = Math.min(maxNameLength, nameCap);
  const descColWidth = Math.max(
    MIN_DESC_COL_WIDTH,
    availableRowWidth - ROW_PREFIX_WIDTH - nameColWidth - COLUMN_GAP.length,
  );
  const descIndentWidth = ROW_PREFIX_WIDTH + nameColWidth + COLUMN_GAP.length;

  return {
    availableRowWidth,
    nameColWidth,
    descColWidth,
    descIndentWidth,
  };
}

/**
 * Compute shared column widths for all rows of the slash suggestion menu.
 */
export function computeSlashMenuWidths(
  items: readonly SlashMenuCommandLike[],
  terminalColumns: number,
): SlashMenuWidths {
  return computeDropdownWidths(items.map(formatSlashCommandLabel), terminalColumns);
}

/**
 * Collapse newlines and repeated whitespace into single spaces and trim ends.
 */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Collapse an unselected item's description into a single truncated line.
 */
export function formatSingleLineDescription(
  description: string,
  width: number,
): string {
  return truncateText(collapseWhitespace(description), width);
}

function wrapParagraph(text: string, width: number): string[] {
  const normalized = text.replace(/[ \t]+/g, " ").trim();
  if (normalized.length === 0) {
    return [""];
  }
  const safeWidth = Math.max(1, width);
  const chars = Array.from(normalized);
  if (chars.length <= safeWidth) {
    return [normalized];
  }

  const lines: string[] = [];
  let start = 0;
  while (start < chars.length) {
    while (start < chars.length && chars[start] === " ") {
      start += 1;
    }
    if (start >= chars.length) {
      break;
    }
    if (chars.length - start <= safeWidth) {
      lines.push(chars.slice(start).join(""));
      break;
    }
    if (chars[start + safeWidth] === " ") {
      lines.push(chars.slice(start, start + safeWidth).join(""));
      start += safeWidth + 1;
      continue;
    }

    let breakIdx = -1;
    for (let i = start + safeWidth - 1; i > start; i -= 1) {
      if (chars[i] === " ") {
        breakIdx = i;
        break;
      }
    }
    if (breakIdx !== -1) {
      lines.push(chars.slice(start, breakIdx).join(""));
      start = breakIdx + 1;
    } else {
      // Hard-break unbroken tokens longer than the column width.
      lines.push(chars.slice(start, start + safeWidth).join(""));
      start += safeWidth;
    }
  }
  return lines.length > 0 ? lines : [""];
}

/**
 * Word-wrap the highlighted item's full description, preserving explicit line breaks.
 */
export function wrapDescriptionText(description: string, width: number): string[] {
  const normalized = description.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) {
    return [""];
  }
  const lines: string[] = [];
  for (const paragraph of normalized.split("\n")) {
    lines.push(...wrapParagraph(paragraph, width));
  }
  return lines.length > 0 ? lines : [""];
}

/**
 * Keep `windowStart` steady while `activeIndex` remains inside the visible slice,
 * scrolling only when the selection moves above or below the window.
 */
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

/**
 * Condense vertical picker chrome progressively when `maxHeightRows` is tight
 * so the picker plus surrounding app chrome stays inside short terminals (12–24 rows).
 */
export function resolvePickerChromeLayout(options: {
  itemCount: number;
  fallbackMaxVisible: number;
  maxHeightRows?: number;
  hasFooter?: boolean;
}): PickerChromeLayout {
  const {
    itemCount,
    fallbackMaxVisible,
    maxHeightRows,
    hasFooter = false,
  } = options;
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
    /** Fewest list rows (items + indicators) this tier is allowed to show. */
    minListRows: number;
    /** Tier 4 folds the up/down indicators into one row when windowing. */
    combinedIndicators: boolean;
  }

  const full: ChromeCandidate = {
    // Border + title + list spacer + optional footer spacer + footer.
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
  // Drop marginTop spacers while keeping outer border, title, and footer.
  const noSpacers: ChromeCandidate = {
    ...full,
    flags: {
      ...full.flags,
      showListSpacer: false,
      showFooterSpacer: false,
    },
    chromeRows: 3 + footerRows,
  };
  // Borderless and spacerless, keeping title, footer, and separate up/down lines.
  const borderless: ChromeCandidate = {
    ...noSpacers,
    flags: { ...noSpacers.flags, showBorder: false },
    chromeRows: 1 + footerRows,
  };
  // Item + indicator + title/footer, with up/down combined into one row.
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
      return pickWindowCapacity(
        itemCount,
        budget,
        chosen.chromeRows,
        chosen.flags,
      );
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

  // Tier 5: ultra-tight (< 4 rows with footer, < 3 rows without footer).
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
