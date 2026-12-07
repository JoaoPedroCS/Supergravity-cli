import React, { useRef } from "react";
import { Box, Text, useInput } from "ink";

export const INIT_PROMPT =
  "Inspect this repository (structure, build/test scripts, conventions, and architecture) and write or update AGENTS.md in the workspace root.";

export interface InitConfirmProps {
  onConfirm: () => void;
  onClose: () => void;
}

/** Inline `AGENTS.md already exists. Update it with /init? y/N` prompt: only `y` confirms; `n`/`Enter`/`Esc` cancel. */
export function InitConfirm({ onConfirm, onClose }: InitConfirmProps): React.JSX.Element {
  const busy = useRef(false);
  useInput((input, key) => {
    if (busy.current) {
      return;
    }
    if (!key.ctrl && !key.meta && (input === "y" || input === "Y")) {
      busy.current = true;
      onClose();
      onConfirm();
      return;
    }
    if (key.escape || key.return || input === "n" || input === "N") {
      onClose();
    }
  });
  return (
    <Box flexShrink={0} flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold>AGENTS.md already exists. Update it with /init? y/N</Text>
      <Text dimColor wrap="truncate">y Update · n/Esc Cancel</Text>
    </Box>
  );
}
