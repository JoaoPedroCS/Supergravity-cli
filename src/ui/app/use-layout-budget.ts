import {
  computeFullHeaderRows,
  HEADER_COMPACT_ROWS,
  HEADER_LINE_ROWS,
  MIN_CHAT_ROWS,
  type HeaderMode,
} from "../Header.js";
import { permissionTitle, wrapText } from "../permission-details.js";
import type { HeaderSize } from "../../store/local-config.js";
import type { SessionState } from "../../types/acp.js";

type LayoutHeaderMode = HeaderMode | "hidden";

/** An empty PromptInput box. */
export const PROMPT_ROWS = 3;
export const FOOTER_ROWS = 1;
/** Content rows every layout keeps, however small. */
const MIN_CONTENT_ROWS = 1;
/** A banner that does not fit boxed keeps this many rows. */
const BANNER_LINE_ROWS = 1;
/** Welcome rows the full header never takes. */
const MIN_WELCOME_ROWS = 3;
/** Content rows the compact header leaves before giving way to the one-line header. */
const MIN_COMPACT_CONTENT_ROWS = 2;
/** Detail rows the permission modal gets before the header drops to one line. */
export const MIN_MODAL_DETAIL_ROWS = 6;
/** Rows a full header leaves for an open overlay. */
const MIN_OVERLAY_ROWS = 9;
/** Chat rows the activity dock never takes. */
const DOCK_MIN_CHAT_ROWS = 3;
/** Smallest details viewport that scrolls; a smaller one shows a single "more lines" row. */
export const MIN_PERMISSION_DETAIL_ROWS = 3;

function permissionTitleRows(
  permission: NonNullable<SessionState["pendingPermission"]>,
  columns?: number,
): number {
  if (columns === undefined) return 1;
  // An ASCII stand-in for the one-cell "◆" mark keeps wrapText on its fast path.
  return wrapText(`* ${permissionTitle(permission)}`, Math.max(10, columns - 4)).length;
}

/** Exact rows the permission modal renders for the given detail viewport. */
export function permissionModalRows(
  permission: NonNullable<SessionState["pendingPermission"]>,
  detailLineCount: number,
  detailViewportRows: number,
  columns?: number,
  showToolName = true,
): number {
  const titleRows = permissionTitleRows(permission, columns);
  const details =
    detailLineCount === 0 || detailViewportRows <= 0
      ? 0
      : 1 +
        (detailLineCount <= detailViewportRows
          ? detailLineCount
          : detailViewportRows < MIN_PERMISSION_DETAIL_ROWS
            ? 1
            : detailViewportRows);
  const optionRows = 1 + Math.max(1, permission.options.length);
  const hintRows = 1;
  return 2 + titleRows + (permission.name && showToolName ? 2 : 0) + details + optionRows + hintRows;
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
  headerRows: number;
  /** How the banner renders when there is one: boxed, or squeezed onto one line. */
  bannerForm: "full" | "line";
  /** Rows for the prompt box and its dropdown: everything but header, banner and footer. */
  promptMaxRows: number;
  showHeaderMascot: boolean;
  overlayBudgetRows: number;
  permissionDetailRows: number;
  /** The permission modal keeps its "Tool:" row; a short terminal drops it before the details. */
  permissionShowToolName: boolean;
  /** Rows the activity dock may use; 0 while a picker/overlay is open, leftover rows under the permission modal. */
  dockMaxRows: number;
}

/**
 * Split the terminal rows between header, chat, overlays and the bottom chrome.
 * Pure arithmetic (no React state), so it is safe to call before early returns.
 *
 * A banner always keeps one row, so a taller terminal never gets a smaller
 * header; it is boxed only when that costs the empty-prompt header nothing.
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
  const wantsHeaderMascot = hasMessages && mascotFitsWidth && pendingPermission === null;
  const fullHeaderRows = computeFullHeaderRows(wantsHeaderMascot, hasError);
  // The modal with its details hidden: title, tool row, options and hint inside the border.
  const modalFixedRows =
    pendingPermission !== null ? permissionModalRows(pendingPermission, 0, 0, columns) : 0;
  // The least the modal shows: title, options and hint, without the "Tool:" row.
  const modalMinRows =
    pendingPermission !== null ? permissionModalRows(pendingPermission, 0, 0, columns, false) : 0;
  // The least the modal may show when the request has details: title, options,
  // hint and MIN_PERMISSION_DETAIL_ROWS of details (the "more lines" marker
  // included), so what is being approved is never off screen. Below that the
  // too-small screen shows instead.
  const detailLineCount = permissionDetailLineCount ?? 0;
  const modalLeastRows =
    pendingPermission !== null && detailLineCount > 0
      ? permissionModalRows(
          pendingPermission,
          detailLineCount,
          Math.min(MIN_PERMISSION_DETAIL_ROWS, detailLineCount),
          columns,
          false,
        )
      : modalMinRows;
  // The details area also takes the blank row above it.
  const detailRowsIn = (contentRows: number) => contentRows - modalFixedRows - 1;
  const modalShown = pendingPermission !== null && permissionDetailLineCount !== undefined;
  const rowsForHeaderMode = (headerMode: LayoutHeaderMode): number =>
    headerScrollsWithChat
      ? 0
      : {
          full: fullHeaderRows,
          compact: HEADER_COMPACT_ROWS,
          line: HEADER_LINE_ROWS,
          hidden: 0,
        }[headerMode];

  // Room targets assume an empty prompt; a taller draft only has to fit.
  const pickHeaderMode = (reservedRows: number, extraPromptRows: number): LayoutHeaderMode => {
    const contentRows = (headerRows: number) =>
      rows - headerRows - PROMPT_ROWS - FOOTER_ROWS - reservedRows;
    const promptFits = (headerRows: number) => contentRows(headerRows) >= extraPromptRows;
    const fitsModal = (headerRows: number) =>
      pendingPermission === null ||
      detailRowsIn(contentRows(headerRows)) >=
        Math.min(MIN_MODAL_DETAIL_ROWS, permissionDetailLineCount ?? MIN_MODAL_DETAIL_ROWS);
    const leaves = (headerRows: number, minRows: number) =>
      contentRows(headerRows) >= minRows && promptFits(headerRows) && fitsModal(headerRows);
    const fullFits = headerScrollsWithChat
      ? contentRows(fullHeaderRows) >= 0
      : leaves(fullHeaderRows, hasMessages ? MIN_CHAT_ROWS : MIN_WELCOME_ROWS) &&
        (!hasOverlay || leaves(fullHeaderRows, MIN_OVERLAY_ROWS));
    if (headerSize !== "small" && fullFits) return "full";
    if (headerScrollsWithChat) return "compact";
    if (leaves(HEADER_COMPACT_ROWS, MIN_COMPACT_CONTENT_ROWS)) return "compact";
    return contentRows(HEADER_LINE_ROWS) >= Math.max(MIN_CONTENT_ROWS, modalShown ? modalLeastRows : 0) &&
      promptFits(HEADER_LINE_ROWS)
      ? "line"
      : "hidden";
  };

  const bannerLineRows = Math.min(bannerRows, BANNER_LINE_ROWS);
  // The prompt and its dropdown get the rows the empty-prompt header leaves, so
  // opening the dropdown never shrinks the header; only a taller draft can.
  const restingMode = pickHeaderMode(bannerLineRows, 0);
  const restingHeaderRows = rowsForHeaderMode(restingMode);
  const headerMode = pickHeaderMode(bannerLineRows, Math.max(0, promptRows - PROMPT_ROWS));
  const headerRows = rowsForHeaderMode(headerMode);
  const boxedBannerFits =
    rows - restingHeaderRows - bannerRows - PROMPT_ROWS - FOOTER_ROWS >= MIN_CONTENT_ROWS;
  const bannerForm =
    bannerRows > BANNER_LINE_ROWS &&
    boxedBannerFits &&
    pickHeaderMode(bannerRows, 0) === restingMode
      ? "full"
      : "line";
  const visibleBannerRows = bannerForm === "full" ? bannerRows : bannerLineRows;
  const showHeaderMascot = wantsHeaderMascot && headerMode === "full";

  const contentRows =
    rows - headerRows - visibleBannerRows - Math.max(promptRows, PROMPT_ROWS) - FOOTER_ROWS;
  const overlayBudgetRows = Math.max(1, contentRows);
  // The details outrank the "Tool:" row: it shows only above the details' minimum.
  const permissionShowToolName = contentRows >= modalLeastRows + (modalFixedRows - modalMinRows);
  const permissionDetailRows = Math.max(
    0,
    permissionShowToolName ? detailRowsIn(contentRows) : contentRows - modalMinRows - 1,
  );
  // Every option of a request and the start of its details stay visible, or the
  // modal is not shown: an option or a command cut off by the terminal edge
  // could be approved unseen.
  const tooSmall =
    rows < PROMPT_ROWS + FOOTER_ROWS + MIN_CONTENT_ROWS ||
    (modalShown && contentRows < modalLeastRows);
  // The dock gives up rows first. Pickers/settings/sessions keep it at 0; the
  // permission modal keeps its full rows and the dock only gets what is left.
  const dockMaxRows =
    pendingPermission !== null && permissionDetailLineCount !== undefined
      ? permissionDetailLineCount > permissionDetailRows
        ? 0
        : Math.max(
          0,
          Math.min(
            dockWantedRows,
            contentRows -
              permissionModalRows(
                pendingPermission,
                permissionDetailLineCount,
                permissionDetailRows,
                columns,
                permissionShowToolName,
              ),
          ),
        )
      : hasOverlay
        ? 0
        : Math.max(0, Math.min(dockWantedRows, contentRows - DOCK_MIN_CHAT_ROWS));
  return {
    tooSmall,
    headerMode,
    headerRows,
    bannerForm,
    promptMaxRows: rows - restingHeaderRows - visibleBannerRows - FOOTER_ROWS,
    dockMaxRows,
    showHeaderMascot,
    overlayBudgetRows,
    permissionDetailRows,
    permissionShowToolName,
  };
}
