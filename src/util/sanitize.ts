const ESCAPE_SEQUENCES_RE =
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c)|(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[\s\S]*?(?:\u001b\\|\u009c)|\u001b[\x20-\x2f]*[\x30-\x7e]/g;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Strip ANSI/OSC/DCS escape sequences and C0, DEL, and C1 control characters
 * from untrusted text.
 */
export function stripTerminalControls(text: string): string {
  if (!text) {
    return "";
  }
  return text.replace(ESCAPE_SEQUENCES_RE, "").replace(CONTROL_CHARS_RE, "");
}
