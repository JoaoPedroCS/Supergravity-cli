import React from "react";
import { Box, Text } from "ink";
import { wrapText } from "./permission-details.js";
import { truncateCells } from "./text-layout.js";
import { useTheme } from "./theme.js";

export interface BannerMessage {
  text: string;
  tone: "error" | "warning";
}

const MAX_BANNER_TEXT_ROWS = 3;
/** Round border (2 columns) plus one column of padding on each side. */
const BANNER_CHROME_COLUMNS = 4;

function bannerLines({ text, tone }: BannerMessage, columns: number): string[] {
  const width = Math.max(1, columns - BANNER_CHROME_COLUMNS);
  const lines = wrapText(`${tone === "error" ? "Error" : "Warning"}: ${text}`, width);
  if (lines.length <= MAX_BANNER_TEXT_ROWS) return lines;
  const kept = lines.slice(0, MAX_BANNER_TEXT_ROWS - 1);
  kept.push(truncateCells(lines.slice(MAX_BANNER_TEXT_ROWS - 1).join(" "), width));
  return kept;
}

/** Rows the banner renders, borders included. */
export function bannerRows(banner: BannerMessage | null, columns: number): number {
  return banner === null ? 0 : 2 + bannerLines(banner, columns).length;
}

export function ErrorBanner({
  banner,
  columns,
  fixedHeight = true,
  oneLine = false,
}: {
  banner: BannerMessage;
  columns: number;
  /** Keep the banner from shrinking when the terminal is short. */
  fixedHeight?: boolean;
  /** Squeeze the banner onto one unboxed row when the boxed form does not fit. */
  oneLine?: boolean;
}): React.JSX.Element {
  const { semantic } = useTheme();
  const color = banner.tone === "error" ? semantic.statusError : semantic.statusWarning;
  if (oneLine) {
    return (
      <Box flexShrink={0} paddingX={1}>
        <Text color={color} wrap="truncate">
          {bannerLines(banner, columns).join(" ")}
        </Text>
      </Box>
    );
  }
  return (
    <Box
      {...(fixedHeight ? { flexShrink: 0 } : {})}
      flexDirection="column"
      borderStyle="round"
      borderColor={color}
      paddingX={1}
    >
      {bannerLines(banner, columns).map((line, index) => (
        <Text key={index} color={color} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  );
}

const NO_SESSION_TEXT = "No active session. Press ← to open Sessions or create a new one.";

/** Rows the no-session banner renders, borders and wordmark included. */
export function noSessionBannerRows(columns: number): number {
  return 3 + wrapText(NO_SESSION_TEXT, Math.max(1, columns - BANNER_CHROME_COLUMNS)).length;
}

export function NoSessionBanner(): React.JSX.Element {
  const { accent, semantic } = useTheme();
  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      borderStyle="round"
      borderColor={semantic.borderSubtle}
      paddingX={1}
    >
      <Text bold color={accent}>
        Supergravity
      </Text>
      <Text dimColor>{NO_SESSION_TEXT}</Text>
    </Box>
  );
}
