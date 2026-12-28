export type RenderObserverTarget = "appRoot" | "header" | "footer" | "activityDock" | "overlay" | "chatStream";

type RenderObserver = (target: RenderObserverTarget) => void;

let activeObserver: RenderObserver | null = null;

export function setRenderObserver(observer: RenderObserver | null): void {
  activeObserver = observer;
}

export function noteRender(target: RenderObserverTarget): void {
  activeObserver?.(target);
}
