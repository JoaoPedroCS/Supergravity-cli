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
 * Compute shared column widths for all rows of the slash suggestion menu.
 */
export function computeSlashMenuWidths(
  items: readonly SlashMenuCommandLike[],
  terminalColumns: number,
): SlashMenuWidths {
  const safeCols =
    Number.isFinite(terminalColumns) && terminalColumns > 0 ? terminalColumns : 80;
  const availableRowWidth = Math.max(
    MIN_AVAILABLE_ROW_WIDTH,
    safeCols - MENU_HORIZONTAL_CHROME,
  );
  const maxNameLength = items.reduce((max, item) => {
    const len = Array.from(formatSlashCommandLabel(item)).length;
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
 * Collapse an unselected item's description into a single truncated line.
 */
export function formatSingleLineDescription(
  description: string,
  width: number,
): string {
  const collapsed = description.replace(/\s+/g, " ").trim();
  return truncateText(collapsed, width);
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
