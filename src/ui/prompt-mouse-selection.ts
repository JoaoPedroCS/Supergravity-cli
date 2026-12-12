import { useEffect, useRef, type RefObject } from "react";
import type { DOMElement } from "ink";
import { getAbsoluteBoxRect } from "./layout-rect.js";
import { subscribeSgrMouse } from "./mouse-events.js";
import { promptInsets } from "./prompt-window.js";
import { promptCharWidth, type InputState } from "./prompt-editing.js";
import {
  computeMouseSelection,
  visualPointToHit,
  type VisualPointHit,
} from "./prompt-wrap.js";
import { extractSgrMousePointerEvents } from "./terminal.js";

export interface UsePromptMouseSelectionOptions {
  enabled: boolean;
  stdin: NodeJS.EventEmitter | undefined;
  boxRef: RefObject<DOMElement | null>;
  compact: boolean;
  hasTopBorder: boolean;
  stateRef: RefObject<InputState>;
  viewportOffsetRef?: RefObject<{ startRow: number; topIndicatorRows: number }>;
  commitState: (next: InputState) => void;
  onCopySelection: () => boolean;
  /** Visual row of the draft drawn on the first text row (non-zero once the body scrolls). */
  firstVisibleRow: number;
}

interface PromptDragState {
  anchorHit: VisualPointHit | null;
  anchorCell: { row: number; col: number } | null;
  lastCell: { row: number; col: number } | null;
  isDragging: boolean;
}

const IDLE_DRAG: PromptDragState = {
  anchorHit: null,
  anchorCell: null,
  lastCell: null,
  isDragging: false,
};

function isRawEscape(chunk: string): boolean {
  return chunk === "\u001b" || /^\u001b\[27(?:;1(?::1)?)?u$/.test(chunk);
}

/**
 * Enable left-button mouse click-to-position and drag-to-select + auto-copy
 * inside the `PromptInput` box.
 */
export function usePromptMouseSelection({
  enabled,
  stdin,
  boxRef,
  compact,
  hasTopBorder,
  stateRef,
  viewportOffsetRef,
  commitState,
  onCopySelection,
  firstVisibleRow,
}: UsePromptMouseSelectionOptions): void {
  const dragRef = useRef<PromptDragState>({ ...IDLE_DRAG });
  const latestRef = useRef({ hasTopBorder, commitState, onCopySelection, firstVisibleRow });
  latestRef.current = { hasTopBorder, commitState, onCopySelection, firstVisibleRow };

  useEffect(() => {
    if (!enabled || !stdin) {
      dragRef.current = { ...IDLE_DRAG };
      return undefined;
    }

    const onData = (chunk: string) => {
      if (isRawEscape(chunk)) {
        if (dragRef.current.anchorHit !== null) {
          dragRef.current = { ...IDLE_DRAG };
          const current = stateRef.current;
          if (current.selectionAnchor !== null) {
            latestRef.current.commitState({ ...current, selectionAnchor: null });
          }
        }
        return;
      }

      const events = extractSgrMousePointerEvents(chunk);
      if (events.length === 0) {
        return;
      }

      const rect = getAbsoluteBoxRect(boxRef.current);
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return;
      }

      const topBorderRows = latestRef.current.hasTopBorder ? 1 : 0;
      const textTop = rect.top + topBorderRows;
      const textHeight = Math.max(1, rect.height - topBorderRows - (compact ? 0 : 1));
      const inset = promptInsets(compact);
      const textLeft = rect.left + inset.left;
      const innerWidth = Math.max(1, rect.width - inset.total);

      const clampCell = (evX: number, evY: number) => ({
        row:
          latestRef.current.firstVisibleRow +
          Math.max(0, Math.min(textHeight - 1, evY - 1 - textTop)),
        col: Math.max(0, Math.min(innerWidth, evX - 1 - textLeft)),
      });

      for (const ev of events) {
        const state = stateRef.current;
        const hitOptions = { charWidth: promptCharWidth(state.pastes) };
        if (ev.kind === "press") {
          if ((ev.button & 3) !== 0) {
            dragRef.current = { ...IDLE_DRAG };
            continue;
          }
          const rawRow = ev.y - 1 - rect.top;
          const rawCol = ev.x - 1 - rect.left;
          const insideBox =
            rawCol >= 0 && rawCol < rect.width && rawRow >= 0 && rawRow < rect.height;
          if (!insideBox) {
            dragRef.current = { ...IDLE_DRAG };
            if (state.selectionAnchor !== null) {
              latestRef.current.commitState({ ...state, selectionAnchor: null });
            }
            continue;
          }
          const textRow = ev.y - 1 - textTop;
          if (textRow < 0 || textRow >= textHeight || state.value.length === 0) {
            dragRef.current = { ...IDLE_DRAG };
            continue;
          }
          const cell = clampCell(ev.x, ev.y);
          const hit = visualPointToHit(state.value, cell.row, cell.col, innerWidth, hitOptions);
          dragRef.current = {
            anchorHit: hit,
            anchorCell: cell,
            lastCell: cell,
            isDragging: false,
          };
          latestRef.current.commitState({
            ...state,
            cursor: hit.index,
            selectionAnchor: null,
          });
        } else if (ev.kind === "drag") {
          const drag = dragRef.current;
          if (!drag.anchorHit || !drag.anchorCell || (ev.button & 3) !== 0) {
            continue;
          }
          const cell = clampCell(ev.x, ev.y);
          if (drag.lastCell && cell.row === drag.lastCell.row && cell.col === drag.lastCell.col) {
            continue;
          }
          drag.lastCell = cell;
          if (cell.row !== drag.anchorCell.row || cell.col !== drag.anchorCell.col) {
            drag.isDragging = true;
          }
          const currentHit = visualPointToHit(
            state.value,
            cell.row,
            cell.col,
            innerWidth,
            hitOptions,
          );
          const nextSel = computeMouseSelection(state.value, drag.anchorHit, currentHit, drag.isDragging);
          latestRef.current.commitState({
            ...state,
            cursor: nextSel.cursor,
            selectionAnchor: nextSel.selectionAnchor,
          });
        } else if (ev.kind === "release") {
          const drag = dragRef.current;
          if (!drag.anchorHit || !drag.anchorCell) {
            continue;
          }
          const cell = drag.isDragging ? clampCell(ev.x, ev.y) : (drag.lastCell ?? drag.anchorCell);
          const didDrag =
            drag.isDragging &&
            (cell.row !== drag.anchorCell.row || cell.col !== drag.anchorCell.col);
          const currentHit = visualPointToHit(
            state.value,
            cell.row,
            cell.col,
            innerWidth,
            hitOptions,
          );
          const nextSel = computeMouseSelection(state.value, drag.anchorHit, currentHit, didDrag);
          dragRef.current = { ...IDLE_DRAG };
          latestRef.current.commitState({
            ...state,
            cursor: nextSel.cursor,
            selectionAnchor: nextSel.selectionAnchor,
          });
          if (didDrag && nextSel.selectionAnchor !== null && nextSel.selectionAnchor !== nextSel.cursor) {
            latestRef.current.onCopySelection();
          }
        }
      }
    };

    return subscribeSgrMouse(stdin, onData);
  }, [enabled, stdin, boxRef, stateRef, compact]);
}
