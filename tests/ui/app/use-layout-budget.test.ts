import { describe, expect, it } from "vitest";
import { useLayoutBudget } from "../../../src/ui/app/use-layout-budget.js";
import type { SessionState } from "../../../src/types/acp.js";

type Input = Parameters<typeof useLayoutBudget>[0];

const PERMISSION = {
  options: [
    { optionId: "a", name: "A", kind: "allow_once" },
    { optionId: "b", name: "B", kind: "reject_once" },
  ],
} as unknown as NonNullable<SessionState["pendingPermission"]>;

function input(overrides: Partial<Input>): Input {
  return {
    rows: 24,
    hasMessages: true,
    hasOverlay: false,
    hasError: false,
    mascotFitsWidth: true,
    pendingPermission: null,
    bannerRows: 0,
    headerScrollsWithChat: false,
    ...overrides,
  };
}

describe("useLayoutBudget", () => {
  it("falls back to the compact header at 24 rows in a chat with the 15-row mascot header", () => {
    expect(useLayoutBudget(input({ rows: 24 }))).toEqual({
      compactHeader: true,
      showHeaderMascot: false,
      overlayBudgetRows: 15,
      permissionDetailRows: 6,
      dockMaxRows: 0,
    });
  });

  it("keeps the full mascot header when 40 rows leave room for chat", () => {
    expect(useLayoutBudget(input({ rows: 40 }))).toEqual({
      compactHeader: false,
      showHeaderMascot: true,
      overlayBudgetRows: 20,
      permissionDetailRows: 11,
      dockMaxRows: 0,
    });
  });

  it("drops one bottom row and stays compact with an overlay at 24 rows", () => {
    expect(useLayoutBudget(input({ rows: 24, hasOverlay: true }))).toMatchObject({
      compactHeader: true,
      overlayBudgetRows: 16,
    });
  });

  it("keeps the 7-row header on the welcome screen at 12 rows without overlay", () => {
    expect(
      useLayoutBudget(input({ rows: 12, hasMessages: false })),
    ).toMatchObject({
      compactHeader: false,
      showHeaderMascot: false,
      overlayBudgetRows: 1,
    });
  });

  it("goes compact on the welcome screen at 12 and 16 rows with an overlay", () => {
    expect(
      useLayoutBudget(input({ rows: 12, hasMessages: false, hasOverlay: true })),
    ).toMatchObject({ compactHeader: true, overlayBudgetRows: 4 });
    expect(
      useLayoutBudget(
        input({ rows: 16, hasMessages: false, hasOverlay: true, mascotFitsWidth: false }),
      ),
    ).toMatchObject({ compactHeader: true, overlayBudgetRows: 8 });
  });

  it("hides the header mascot and floors permission details at 3 rows while a permission is pending", () => {
    expect(
      useLayoutBudget(
        input({ rows: 24, hasOverlay: true, pendingPermission: PERMISSION }),
      ),
    ).toEqual({
      compactHeader: false,
      showHeaderMascot: false,
      overlayBudgetRows: 13,
      permissionDetailRows: 3,
      dockMaxRows: 0,
    });
  });

  it("takes the header out of the fixed layout when it scrolls with the chat", () => {
    expect(
      useLayoutBudget(input({ rows: 24, headerScrollsWithChat: true })),
    ).toMatchObject({
      compactHeader: false,
      showHeaderMascot: true,
      overlayBudgetRows: 19,
    });
  });

  it("gives the dock rows only when no modal is open and keeps the footer", () => {
    expect(useLayoutBudget(input({ rows: 24, dockWantedRows: 9 })).dockMaxRows).toBe(9);
    expect(useLayoutBudget(input({ rows: 24, dockWantedRows: 30 })).dockMaxRows).toBeLessThan(24 - 5 - 3);
    expect(useLayoutBudget(input({ rows: 12, dockWantedRows: 9 })).dockMaxRows).toBe(0);
    expect(useLayoutBudget(input({ rows: 24, dockWantedRows: 9, hasOverlay: true })).dockMaxRows).toBe(0);
    expect(
      useLayoutBudget(input({ rows: 24, dockWantedRows: 9, hasOverlay: true, pendingPermission: PERMISSION }))
        .dockMaxRows,
    ).toBe(0);
  });
});
