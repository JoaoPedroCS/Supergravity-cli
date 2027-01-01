import React from "react";
import { Box, Text } from "ink";
import { stripTerminalControls } from "../util/terminal-text.js";
import {
  classifyMarkdownLine,
  formatCodeLangHeader,
  formatInlineLineText,
  formatLinkParts,
  tableCellSegments,
  parseInlineSegments,
  scanFences,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
  updateIncrementalMarkdown,
  type FenceSegment,
  type IncrementalMarkdownState,
  type KeyedMarkdownBlock,
  type LinkRenderOptions,
  type MarkdownBlock,
  type TextSegment,
} from "./chat-markdown-parse.js";
import type { SemanticPalette } from "./semantic-colors.js";
import { supportsHyperlinks } from "./terminal.js";

export {
  formatCodeLangHeader,
  formatInlineLineText,
  tableCellSegments,
  parseInlineSegments,
  scanFences,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
  supportsHyperlinks,
  updateIncrementalMarkdown,
  type FenceSegment,
  type IncrementalMarkdownState,
  type KeyedMarkdownBlock,
  type LinkRenderOptions,
  type MarkdownBlock,
  type TextSegment,
};

export function renderSegments(
  segments: readonly TextSegment[],
  linkOptions: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
  semantic: SemanticPalette,
  resolved = false,
): React.ReactNode {
  return segments.map((seg, i) => {
    if (!seg.bold && !seg.italic && !seg.strike && !seg.code && seg.url === undefined) {
      return seg.text;
    }
    const color = seg.code ? semantic.codeInline : seg.url !== undefined ? semantic.link : undefined;
    const parts =
      seg.url === undefined
        ? undefined
        : resolved
          ? { text: seg.text }
          : formatLinkParts(seg.text, seg.url, linkOptions);
    const link = parts && linkOptions.hyperlinksEnabled && !parts.plain;
    const styled = (
      <Text
        key={i}
        bold={seg.bold}
        italic={seg.italic}
        strikethrough={seg.strike}
        underline={seg.url !== undefined}
        color={color}
      >
        {link
          ? `\u001b]8;;${stripTerminalControls(seg.url!)}\u0007${parts.text}\u001b]8;;\u0007`
          : (parts?.text ?? seg.text)}
      </Text>
    );
    const host = parts?.host;
    if (host === undefined) return styled;
    return (
      <React.Fragment key={i}>
        {styled}
        <Text dimColor>{` (${host})`}</Text>
      </React.Fragment>
    );
  });
}

export function renderInlineLine(
  line: string,
  keyPrefix: string,
  linkOptions: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
  semantic: SemanticPalette,
): React.JSX.Element {
  const parsed = classifyMarkdownLine(line);
  switch (parsed.kind) {
    case "hr":
      return (
        <Box
          key={keyPrefix}
          width="100%"
          borderStyle="single"
          borderTop
          borderBottom={false}
          borderLeft={false}
          borderRight={false}
          borderColor={semantic.borderSubtle}
        />
      );
    case "heading":
      return (
        <Text
          key={keyPrefix}
          bold
          underline={parsed.level === 1}
          color={parsed.level <= 2 ? undefined : semantic.textMuted}
        >
          {parsed.segments.length === 0 ? " " : renderSegments(parsed.segments, linkOptions, semantic)}
        </Text>
      );
    case "blockquote":
      return (
        <Text key={keyPrefix}>
          <Text color={semantic.borderSubtle}>{"│ "}</Text>
          <Text color={semantic.textMuted}>{renderSegments(parsed.segments, linkOptions, semantic)}</Text>
        </Text>
      );
    case "list":
      return (
        <Text key={keyPrefix} dimColor={parsed.item.done}>
          <Text color={semantic.textMuted}>{`${parsed.item.marker} `}</Text>
          {renderSegments(parsed.segments, linkOptions, semantic)}
        </Text>
      );
    case "text":
      if (parsed.segments.length === 0) {
        return <Text key={keyPrefix}> </Text>;
      }
      return <Text key={keyPrefix}>{renderSegments(parsed.segments, linkOptions, semantic)}</Text>;
  }
}
