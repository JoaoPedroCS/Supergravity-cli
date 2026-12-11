import {
  computeFullHeaderRows,
  HEADER_COMPACT_ROWS,
  HEADER_LINE_ROWS,
  MIN_CHAT_ROWS,
  type HeaderMode,
} from "../Header.js";
import { wrapText } from "../permission-details.js";
import type { HeaderSize } from "../../store/local-config.js";
import type { SessionState } from "../../types/acp.js";

/** An empty PromptInput box. */
const PROMPT_ROWS = 3;
const FOOTER_ROWS = 1;
/** Welcome rows the full header never takes. */
const MIN_WELCOME_ROWS = 3;
/** Content rows the compact header leaves before giving way to the one-line header. */
const MIN_COMPACT_CONTENT_ROWS = 2;
/** Detail rows the permission modal gets before the header drops to one line. */
const MIN_MODAL_DETAIL_ROWS = 6;

export type LayoutHeaderMode = HeaderMode | "hidden";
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
  /** Any overlay, permission modal or ask-question picker is open. */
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
  /** Measured PromptInput height, its dropdown included (an empty box is 3). */
  promptRows?: number;
  /** Rows the activity dock would like (0 when it has nothing to show). */
  dockWantedRows?: number;
  /**
   * Set only while the permission modal itself is on screen (no other overlay):
   * its detail line count, so the dock can use the rows the modal leaves free.
   */
  permissionDetailLineCount?: number;
}

export interface LayoutBudget {
  /** Fewer rows than the prompt and footer need plus one: show only a notice and the footer. */
  tooSmall: boolean;
  headerMode: LayoutHeaderMode;
  /** The error banner fits above the prompt and footer. */
  bannerVisible: boolean;
  /** Rows for the prompt box and its dropdown: everything but header, banner and footer. */
  promptMaxRows: number;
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
  promptRows = PROMPT_ROWS,
  dockWantedRows = 0,
  permissionDetailLineCount,
}: LayoutBudgetInput): LayoutBudget {
  const wantsHeaderMascot =
    hasMessages && mascotFitsWidth && pendingPermission === null;
  // Room targets (chat, welcome, overlay) assume an empty prompt; a taller draft
  // or an open dropdown only has to fit, so it never flips the header on its own.
  const extraPromptRows = Math.max(0, promptRows - PROMPT_ROWS);
  const bottomChromeRows = PROMPT_ROWS + FOOTER_ROWS + extraPromptRows;
  const tooSmall = rows < PROMPT_ROWS + FOOTER_ROWS + 1;
  // The banner yields before the one-line header so the mode never steps down as rows grow.
  const bannerVisible = rows >= bottomChromeRows + bannerRows + HEADER_LINE_ROWS + 1;
  const visibleBannerRows = bannerVisible ? bannerRows : 0;
  const fullHeaderRows = computeFullHeaderRows(wantsHeaderMascot, hasError);
  const freeRows = (headerRows: number) =>
    rows - headerRows - bottomChromeRows - visibleBannerRows;
  const titleExtraRows =
    pendingPermission !== null
      ? permissionTitleRows(pendingPermission, columns) - 1
      : 0;
  const detailRowsUnder = (headerRows: number) =>
    freeRows(headerRows) -
    PERMISSION_MODAL_CHROME_ROWS -
    titleExtraRows -
    (pendingPermission?.options.length ?? 0) -
    1;
  const fitsModal = (headerRows: number) =>
    pendingPermission === null ||
    detailRowsUnder(headerRows) >=
      Math.min(MIN_MODAL_DETAIL_ROWS, permissionDetailLineCount ?? MIN_MODAL_DETAIL_ROWS);
  const leaves = (headerRows: number, contentRows: number) =>
    freeRows(headerRows) >= 0 && freeRows(headerRows) + extraPromptRows >= contentRows;
  const fullFits = headerScrollsWithChat
    ? rows >= fullHeaderRows + bottomChromeRows + visibleBannerRows
    : leaves(fullHeaderRows, hasMessages ? MIN_CHAT_ROWS : MIN_WELCOME_ROWS) &&
      (!hasOverlay || leaves(fullHeaderRows, MIN_OVERLAY_ROWS)) &&
      fitsModal(fullHeaderRows);
  const pinnedMode = (): LayoutHeaderMode => {
    if (leaves(HEADER_COMPACT_ROWS, MIN_COMPACT_CONTENT_ROWS) && fitsModal(HEADER_COMPACT_ROWS)) {
      return "compact";
    }
    return leaves(HEADER_LINE_ROWS, 1) ? "line" : "hidden";
  };
  const headerMode: LayoutHeaderMode =
    headerSize !== "small" && fullFits
      ? "full"
      : headerScrollsWithChat
        ? "compact"
        : pinnedMode();
  const showHeaderMascot = wantsHeaderMascot && headerMode === "full";
  const headerRows = headerScrollsWithChat
    ? 0
    : { full: fullHeaderRows, compact: HEADER_COMPACT_ROWS, line: HEADER_LINE_ROWS, hidden: 0 }[
        headerMode
      ];
  const overlayBudgetRows = Math.max(1, freeRows(headerRows));
  const permissionDetailRows = Math.max(
    MIN_PERMISSION_DETAIL_ROWS,
    detailRowsUnder(headerRows),
  );
  // The dock gives up rows first. Pickers/settings/sessions keep it at 0; the
  // permission modal keeps its full rows and the dock only gets what is left.
  const chatFreeRows = freeRows(headerRows);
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
    tooSmall,
    headerMode,
    bannerVisible,
    promptMaxRows: rows - headerRows - visibleBannerRows - FOOTER_ROWS,
    dockMaxRows,
    showHeaderMascot,
    overlayBudgetRows,
    permissionDetailRows,
  };
}
