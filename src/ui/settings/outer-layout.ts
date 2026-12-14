export interface OuterLayout {
  showBorder: boolean;
  showSpacer: boolean;
  showFooter: boolean;
  contentBudget: number | null;
}

export function resolveOuterLayout(maxHeightRows?: number, showHints = true): OuterLayout {
  if (maxHeightRows === undefined || !Number.isFinite(maxHeightRows)) {
    return {
      showBorder: true,
      showSpacer: true,
      showFooter: showHints,
      contentBudget: null,
    };
  }
  const budget = Math.max(1, Math.floor(maxHeightRows));
  if (budget >= 11) {
    return {
      showBorder: true,
      showSpacer: true,
      showFooter: showHints,
      contentBudget: budget - (showHints ? 6 : 4),
    };
  }
  if (budget >= 9) {
    return {
      showBorder: true,
      showSpacer: false,
      showFooter: false,
      contentBudget: budget - 3,
    };
  }
  return {
    showBorder: false,
    showSpacer: false,
    showFooter: false,
    contentBudget: budget - 1,
  };
}
