import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { PendingPermission } from "../types/acp.js";

export interface PermissionModalProps {
  permission: PendingPermission;
  onSelect: (optionId: string) => void;
  onCancel: () => void;
}

function formatRawInput(rawInput: unknown): string | null {
  if (rawInput === undefined || rawInput === null) {
    return null;
  }

  let text: string;
  if (typeof rawInput === "string") {
    text = rawInput;
  } else {
    try {
      text = JSON.stringify(rawInput);
    } catch {
      text = String(rawInput);
    }
  }

  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
}

/**
 * Render a dynamic permission prompt modal using the options provided by `agy`.
 */
export function PermissionModal({
  permission,
  onSelect,
  onCancel,
}: PermissionModalProps): React.JSX.Element {
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    setSelectedIndex(0);
  }, [permission.toolCallId]);

  const options = permission.options;
  const clampedIndex =
    options.length > 0
      ? ((selectedIndex % options.length) + options.length) % options.length
      : 0;

  const inputPreview = useMemo(
    () => formatRawInput(permission.rawInput),
    [permission.rawInput],
  );

  useInput((_input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (options.length === 0) {
      return;
    }

    if (key.upArrow) {
      setSelectedIndex((prev) => (prev - 1 + options.length) % options.length);
      return;
    }

    if (key.downArrow) {
      setSelectedIndex((prev) => (prev + 1) % options.length);
      return;
    }

    if (key.return) {
      const chosen = options[clampedIndex];
      if (chosen) {
        onSelect(chosen.optionId);
      }
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      paddingY={0}
    >
      <Box flexDirection="row" justifyContent="space-between" gap={2}>
        <Text bold color="yellow">
          {permission.title ?? "Permission Required"}
        </Text>
        <Text dimColor>↑/↓ Navigate · Enter Select · Esc Cancel</Text>
      </Box>

      {permission.name ? (
        <Box marginTop={1}>
          <Text dimColor>Tool: </Text>
          <Text bold>{permission.name}</Text>
        </Box>
      ) : null}

      {inputPreview ? (
        <Box>
          <Text dimColor>Input: {inputPreview}</Text>
        </Box>
      ) : null}

      {options.length === 0 ? (
        <Box marginTop={1}>
          <Text dimColor>No permission options provided.</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {options.map((opt, index) => {
            const isSelected = index === clampedIndex;
            return (
              <Box key={opt.optionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? "yellow" : undefined} bold={isSelected}>
                  {isSelected ? "❯" : " "} {opt.name}
                </Text>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
