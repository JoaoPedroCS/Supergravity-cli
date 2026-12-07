import React, { useRef } from "react";
import { Box, Text, useInput } from "ink";

export interface LogoutConfirmProps {
  /** Runs the ACP `logout`; resolves with the banner text. */
  onConfirm: () => Promise<string>;
  onClose: () => void;
  /** Shown as the banner after the confirm closes (success text or error). */
  onResult: (message: string) => void;
}

/** Inline `Log out of agy? y/N` prompt: only `y` logs out; anything else cancels. */
export function LogoutConfirm({ onConfirm, onClose, onResult }: LogoutConfirmProps): React.JSX.Element {
  const busy = useRef(false);
  useInput((input, key) => {
    if (busy.current) {
      return;
    }
    if (!key.ctrl && !key.meta && (input === "y" || input === "Y")) {
      busy.current = true;
      onClose();
      onConfirm()
        .then(onResult)
        .catch((error: unknown) => onResult(error instanceof Error ? error.message : String(error)));
      return;
    }
    if (key.escape || key.return || input === "n" || input === "N") {
      onClose();
    }
  });
  return (
    <Box flexShrink={0} flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold>Log out of agy? y/N</Text>
      <Text dimColor wrap="truncate">y Log out · n/Esc Cancel</Text>
    </Box>
  );
}
