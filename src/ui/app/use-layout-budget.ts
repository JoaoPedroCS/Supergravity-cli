import { computeFullHeaderRows, HEADER_COMPACT_ROWS, MIN_CHAT_ROWS } from "../Header.js";
import { wrapText } from "../permission-details.js";
import type { HeaderSize } from "../../store/local-config.js";
import type { SessionState } from "../../types/acp.js";

/** PromptInput (3) + ModeBar (1) + StatusLine (1). */
const BOTTOM_CHROME_ROWS = 5;
// The ModeBar is hidden while an overlay is open to give pickers a spare row.
const BOTTOM_CHROME_ROWS_OVERLAY = BOTTOM_CHROME_ROWS - 1;
/** Permission modal rows besides its options and scrollable details. */
const PERMISSION_MODAL_CHROME_ROWS = 8;
/** Minimum rows reserved for overlay pickers before falling back to compact header. */
const MIN_OVERLAY_ROWS = 9;
/** Chat rows the activity dock never takes. */
const DOCK_MIN_CHAT_ROWS = 3;
/** Smallest scrollable details area the permission modal keeps. */
const MIN_PERMISSION_DETAIL_ROWS = 3;

function permissionTitleRows(
  permission: NonNullable<SessionState["pendingPermission"]>,
  columns?: number,
): number {
  if (columns === undefined) return 1;
  const title = permission.title ?? "Permission Required";
  return wrapText(title, Math.max(10, columns - 4)).length;
}

/** Exact rows the permission modal renders for the given detail viewport. */
export function permissionModalRows(
  permission: NonNullable<SessionState["pendingPermission"]>,
  detailLineCount: number,
  detailViewportRows: number,
  columns?: number,
): number {
  const titleRows = permissionTitleRows(permission, columns);
  const details =
    detailLineCount === 0 ? 0 : 1 + Math.min(detailLineCount, detailViewportRows);
  const optionRows = 1 + Math.max(1, permission.options.length);
  return 2 + titleRows + (permission.name ? 2 : 0) + details + optionRows;
}

export interface LayoutBudgetInput {
  rows: number;
  columns?: number;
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
  /** User preference for full vs compact text-only header. */
  headerSize?: HeaderSize;
  /** Rows the activity dock would like (0 when it has nothing to show). */
  dockWantedRows?: number;
  /**
   * Set only while the permission modal itself is on screen (no other overlay):
   * its detail line count, so the dock can use the rows the modal leaves free.
   */
  permissionDetailLineCount?: number;
}

export interface LayoutBudget {
  compactHeader: boolean;
  showHeaderMascot: boolean;
  overlayBudgetRows: number;
  permissionDetailRows: number;
  /** Rows the activity dock may use; 0 while a picker/overlay is open, leftover rows under the permission modal. */
  dockMaxRows: number;
}

/**
 * Split the terminal rows between header, chat, overlays and the bottom chrome.
 * Pure arithmetic (no React state), so it is safe to call before early returns.
 */
export function useLayoutBudget({
  rows,
  columns,
  hasMessages,
  hasOverlay,
  hasError,
  mascotFitsWidth,
  pendingPermission,
  bannerRows,
  headerScrollsWithChat,
  headerSize = "full",
  dockWantedRows = 0,
  permissionDetailLineCount,
}: LayoutBudgetInput): LayoutBudget {
  const wantsHeaderMascot =
    hasMessages && mascotFitsWidth && pendingPermission === null;
  const bottomChromeRows = hasOverlay
    ? BOTTOM_CHROME_ROWS_OVERLAY
    : BOTTOM_CHROME_ROWS;
  const fullHeaderRows = computeFullHeaderRows(wantsHeaderMascot, hasError);
  // Switch to a compact text-only header when requested by headerSize or whenever
  // the full header would leave fewer than MIN_CHAT_ROWS or squeeze an overlay.
  const compactHeader =
    headerSize === "small" ||
    (headerScrollsWithChat
      ? rows < fullHeaderRows + bottomChromeRows + bannerRows
      : (hasMessages &&
          rows < fullHeaderRows + MIN_CHAT_ROWS + bottomChromeRows + bannerRows) ||
        (hasOverlay &&
          rows <
            fullHeaderRows + bottomChromeRows + bannerRows + MIN_OVERLAY_ROWS));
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
  const titleExtraRows =
    pendingPermission !== null
      ? permissionTitleRows(pendingPermission, columns) - 1
      : 0;
  const permissionDetailRows = Math.max(
    MIN_PERMISSION_DETAIL_ROWS,
    rows -
      headerRows -
      bottomChromeRows -
      bannerRows -
      PERMISSION_MODAL_CHROME_ROWS -
      titleExtraRows -
      (pendingPermission?.options.length ?? 0) -
      1,
  );
  // The dock gives up rows first. Pickers/settings/sessions keep it at 0; the
  // permission modal keeps its full rows and the dock only gets what is left.
  const chatFreeRows = rows - headerRows - bottomChromeRows - bannerRows;
  const dockMaxRows =
    pendingPermission !== null && permissionDetailLineCount !== undefined
      ? Math.max(
          0,
          Math.min(
            dockWantedRows,
            chatFreeRows -
              permissionModalRows(
                pendingPermission,
                permissionDetailLineCount,
                permissionDetailRows,
                columns,
              ),
          ),
        )
      : hasOverlay
        ? 0
        : Math.max(0, Math.min(dockWantedRows, chatFreeRows - DOCK_MIN_CHAT_ROWS));
  return {
    dockMaxRows,
    compactHeader,
    showHeaderMascot,
    overlayBudgetRows,
    permissionDetailRows,
  };
}
