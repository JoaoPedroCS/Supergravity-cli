import { stripTerminalControls } from "../../util/terminal-text.js";
import type { Chrome, HeaderSize } from "../../store/local-config.js";
import type { SessionState } from "../../types/acp.js";
import {
  computeFullHeaderRows,
  HEADER_COMPACT_ROWS,
  HEADER_LINE_ROWS,
  type HeaderMode,
  MIN_CHAT_ROWS,
} from "../Header.js";
import { permissionTitle, wrapText } from "../permission-details.js";

type LayoutHeaderMode = HeaderMode | "hidden";

export const PROMPT_ROWS = 3;
const COMPACT_PROMPT_ROWS = 2;

export function promptRestRows(chrome: Chrome = "standard"): number {
  return chrome === "compact" ? COMPACT_PROMPT_ROWS : PROMPT_ROWS;
}
export const FOOTER_ROWS = 1;
const MIN_CONTENT_ROWS = 1;
const BANNER_LINE_ROWS = 1;
const MIN_WELCOME_ROWS = 3;
const MIN_COMPACT_CONTENT_ROWS = 2;
export const MIN_MODAL_DETAIL_ROWS = 6;
const MIN_OVERLAY_ROWS = 9;
const DOCK_MIN_CHAT_ROWS = 3;
export const MIN_PERMISSION_DETAIL_ROWS = 3;

export type PermissionForm = "full" | "tight" | "compact";

function permissionTitleRows(permission: NonNullable<SessionState["pendingPermission"]>, columns?: number): number {
  if (columns === undefined) return 1;
  return wrapText(`* ${permissionTitle(permission)}`, Math.max(10, columns - 4)).length;
}

export function permissionOptionLines(name: string, index: number, columns: number): string[] {
  const prefix = index < 9 ? `${index + 1}. ` : "";
  return wrapText(prefix + stripTerminalControls(name), Math.max(1, columns - 6));
}

export function permissionModalRows(
  permission: NonNullable<SessionState["pendingPermission"]>,
  detailLineCount: number,
  detailViewportRows: number,
  columns?: number,
  form: PermissionForm = "full",
): number {
  const gap = form === "compact" ? 0 : 1;
  const titleRows = permissionTitleRows(permission, columns);
  const toolRows = permission.name && form === "full" ? gap + 1 : 0;
  const details =
    detailLineCount === 0 || detailViewportRows <= 0 ? 0 : gap + Math.min(detailLineCount, detailViewportRows);
  const optionRows =
    gap +
    Math.max(
      1,
      permission.options.reduce(
        (count, option, index) =>
          count + (columns === undefined ? 1 : permissionOptionLines(option.name, index, columns).length),
        0,
      ),
    );
  const hintRows = form === "compact" ? 0 : 1;
  return 2 + titleRows + toolRows + details + optionRows + hintRows;
}

export interface LayoutBudgetInput {
  rows: number;
  columns?: number;
  hasMessages: boolean;
  hasOverlay: boolean;
  hasError: boolean;
  mascotFitsWidth: boolean;
  pendingPermission: SessionState["pendingPermission"];
  bannerRows: number;
  headerScrollsWithChat: boolean;
  headerSize?: HeaderSize;
  chrome?: Chrome;
  promptRows?: number;
  searching?: boolean;
  dockWantedRows?: number;
  permissionDetailLineCount?: number;
}

export interface LayoutBudget {
  tooSmall: boolean;
  headerMode: LayoutHeaderMode;
  headerRows: number;
  bannerForm: "full" | "line";
  promptMaxRows: number;
  showHeaderMascot: boolean;
  contentRows: number;
  overlayBudgetRows: number;
  permissionDetailRows: number;
  permissionForm: PermissionForm;
  dockMaxRows: number;
}

export function computeLayoutBudget({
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
  chrome = "standard",
  searching = false,
  promptRows: measuredPromptRows,
  dockWantedRows = 0,
  permissionDetailLineCount,
}: LayoutBudgetInput): LayoutBudget {
  const restRows = searching ? 1 : promptRestRows(chrome);
  const promptRows = searching ? 1 : (measuredPromptRows ?? restRows);
  const fixedBottomRows = FOOTER_ROWS;
  const wantsHeaderMascot = hasMessages && mascotFitsWidth && pendingPermission === null;
  const fullHeaderRows = computeFullHeaderRows(wantsHeaderMascot, hasError);
  const modalFixedRows = pendingPermission !== null ? permissionModalRows(pendingPermission, 0, 0, columns) : 0;
  const detailLineCount = permissionDetailLineCount ?? 0;
  const modalRowsWith = (detailRows: number, form: PermissionForm): number =>
    pendingPermission !== null ? permissionModalRows(pendingPermission, detailLineCount, detailRows, columns, form) : 0;
  const modalTightRows = modalRowsWith(MIN_PERMISSION_DETAIL_ROWS, "tight");
  const modalLeastRows = modalRowsWith(1, "compact");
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

  const pickHeaderMode = (reservedRows: number, extraPromptRows: number): LayoutHeaderMode => {
    const contentRows = (headerRows: number) => rows - headerRows - restRows - fixedBottomRows - reservedRows;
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
    if (chrome === "compact") {
      if (headerScrollsWithChat) return "line";
    } else {
      if (headerSize !== "small" && fullFits) return "full";
      if (headerScrollsWithChat) return "compact";
      if (leaves(HEADER_COMPACT_ROWS, MIN_COMPACT_CONTENT_ROWS)) return "compact";
    }
    return contentRows(HEADER_LINE_ROWS) >= Math.max(MIN_CONTENT_ROWS, modalShown ? modalTightRows : 0) &&
      promptFits(HEADER_LINE_ROWS)
      ? "line"
      : "hidden";
  };

  const bannerLineRows = Math.min(bannerRows, BANNER_LINE_ROWS);
  const restingMode = pickHeaderMode(bannerLineRows, 0);
  const restingHeaderRows = rowsForHeaderMode(restingMode);
  const headerMode = modalShown ? restingMode : pickHeaderMode(bannerLineRows, Math.max(0, promptRows - restRows));
  const headerRows = rowsForHeaderMode(headerMode);
  const boxedBannerFits = rows - restingHeaderRows - bannerRows - restRows - fixedBottomRows >= MIN_CONTENT_ROWS;
  const bannerForm =
    bannerRows > BANNER_LINE_ROWS && boxedBannerFits && pickHeaderMode(bannerRows, 0) === restingMode ? "full" : "line";
  const visibleBannerRows = bannerForm === "full" ? bannerRows : bannerLineRows;
  const showHeaderMascot = wantsHeaderMascot && headerMode === "full";

  const promptMaxRows = modalShown
    ? Math.max(
        restRows,
        rows - headerRows - visibleBannerRows - fixedBottomRows - modalRowsWith(MIN_MODAL_DETAIL_ROWS, "full"),
      )
    : rows - restingHeaderRows - visibleBannerRows - fixedBottomRows;
  const visiblePromptRows = Math.max(restRows, modalShown ? Math.min(promptRows, promptMaxRows) : promptRows);
  const contentRows = rows - headerRows - visibleBannerRows - visiblePromptRows - fixedBottomRows;
  const overlayBudgetRows = Math.max(1, contentRows);
  const permissionForm: PermissionForm =
    contentRows >= modalRowsWith(MIN_PERMISSION_DETAIL_ROWS, "full")
      ? "full"
      : contentRows >= modalTightRows
        ? "tight"
        : "compact";
  const permissionDetailRows = Math.max(
    0,
    contentRows - modalRowsWith(0, permissionForm) - (permissionForm === "compact" ? 0 : 1),
  );
  const tooSmall = rows < restRows + fixedBottomRows + MIN_CONTENT_ROWS || (modalShown && contentRows < modalLeastRows);
  const dockMaxRows =
    pendingPermission !== null && permissionDetailLineCount !== undefined
      ? permissionDetailLineCount > permissionDetailRows
        ? 0
        : Math.max(0, Math.min(dockWantedRows, contentRows - modalRowsWith(permissionDetailRows, permissionForm)))
      : hasOverlay
        ? 0
        : Math.max(0, Math.min(dockWantedRows, contentRows - DOCK_MIN_CHAT_ROWS));
  return {
    tooSmall,
    headerMode,
    headerRows,
    bannerForm,
    promptMaxRows,
    dockMaxRows,
    showHeaderMascot,
    contentRows: Math.max(0, contentRows),
    overlayBudgetRows,
    permissionDetailRows,
    permissionForm,
  };
}

export const useLayoutBudget = computeLayoutBudget;
