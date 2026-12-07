import { computeFullHeaderRows, HEADER_COMPACT_ROWS, MIN_CHAT_ROWS } from "../Header.js";
import type { SessionState } from "../../types/acp.js";

/** PromptInput (3) + ModeBar (1) + StatusLine (1). */
const BOTTOM_CHROME_ROWS = 5;
// The ModeBar is hidden while an overlay is open to give pickers a spare row.
const BOTTOM_CHROME_ROWS_OVERLAY = BOTTOM_CHROME_ROWS - 1;
/** Permission modal rows besides its options and scrollable details. */
const PERMISSION_MODAL_CHROME_ROWS = 8;
/** Minimum rows reserved for overlay pickers before falling back to compact header. */
const MIN_OVERLAY_ROWS = 9;
/** Smallest scrollable details area the permission modal keeps. */
const MIN_PERMISSION_DETAIL_ROWS = 3;

export interface LayoutBudgetInput {
  rows: number;
  hasMessages: boolean;
  /** Any overlay, permission modal or ask-question picker is replacing the ModeBar. */
  hasOverlay: boolean;
  /** The session header carries an error line. */
  hasError: boolean;
  mascotFitsWidth: boolean;
  pendingPermission: SessionState["pendingPermission"];
  bannerRows: number;
  /** The header lives inside the chat scrollback instead of the fixed layout. */
  headerScrollsWithChat: boolean;
}

export interface LayoutBudget {
  compactHeader: boolean;
  showHeaderMascot: boolean;
  headerRows: number;
  overlayBudgetRows: number;
  permissionDetailRows: number;
}

/**
 * Split the terminal rows between header, chat, overlays and the bottom chrome.
 * Pure arithmetic (no React state), so it is safe to call before early returns.
 */
export function useLayoutBudget({
  rows,
  hasMessages,
  hasOverlay,
  hasError,
  mascotFitsWidth,
  pendingPermission,
  bannerRows,
  headerScrollsWithChat,
}: LayoutBudgetInput): LayoutBudget {
  const wantsHeaderMascot =
    hasMessages && mascotFitsWidth && pendingPermission === null;
  const bottomChromeRows = hasOverlay
    ? BOTTOM_CHROME_ROWS_OVERLAY
    : BOTTOM_CHROME_ROWS;
  const fullHeaderRows = computeFullHeaderRows(wantsHeaderMascot, hasError);
  // Switch to a compact text-only header whenever the full header would leave
  // fewer than MIN_CHAT_ROWS for the chat viewport or squeeze an overlay.
  const compactHeader = headerScrollsWithChat
    ? rows < fullHeaderRows + bottomChromeRows + bannerRows
    : (hasMessages &&
        rows < fullHeaderRows + MIN_CHAT_ROWS + bottomChromeRows + bannerRows) ||
      (hasOverlay &&
        rows <
          fullHeaderRows + bottomChromeRows + bannerRows + MIN_OVERLAY_ROWS);
  const showHeaderMascot = wantsHeaderMascot && !compactHeader;
  const headerRows = headerScrollsWithChat
    ? 0
    : compactHeader
      ? HEADER_COMPACT_ROWS
      : fullHeaderRows;
  const overlayBudgetRows = Math.max(
    1,
    rows - headerRows - bottomChromeRows - bannerRows,
  );
  const permissionDetailRows = Math.max(
    MIN_PERMISSION_DETAIL_ROWS,
    rows -
      headerRows -
      bottomChromeRows -
      bannerRows -
      PERMISSION_MODAL_CHROME_ROWS -
      (pendingPermission?.options.length ?? 0) -
      1,
  );
  return {
    compactHeader,
    showHeaderMascot,
    headerRows,
    overlayBudgetRows,
    permissionDetailRows,
  };
}
