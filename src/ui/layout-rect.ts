import type { DOMElement } from "ink";
import type { MouseClick } from "./terminal.js";

export const MASCOT_MIN_COLUMNS = 70;

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function getAbsoluteBoxRect(node: DOMElement | null): BoxRect | null {
  if (!node?.yogaNode) {
    return null;
  }

  let left = node.yogaNode.getComputedLeft();
  let top = node.yogaNode.getComputedTop();
  const width = node.yogaNode.getComputedWidth();
  const height = node.yogaNode.getComputedHeight();

  let current = node.parentNode;
  while (current) {
    if (current.yogaNode) {
      left += current.yogaNode.getComputedLeft();
      top += current.yogaNode.getComputedTop();
    }
    const offsetX = current.style?.contentOffsetX;
    if (typeof offsetX === "number" && Number.isFinite(offsetX)) {
      left -= offsetX;
    }
    const offsetY = current.style?.contentOffsetY;
    if (typeof offsetY === "number" && Number.isFinite(offsetY)) {
      top -= offsetY;
    }
    current = current.parentNode;
  }

  return { left, top, width, height };
}

export function isClickInsideRect(click: MouseClick, rect: BoxRect): boolean {
  const x = click.x - 1;
  const y = click.y - 1;
  return x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height;
}
