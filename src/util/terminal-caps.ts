const OSC8_TERM_PROGRAMS = /^(iTerm\.app|WezTerm|vscode|Hyper|ghostty|Alacritty|Tabby|WarpTerminal|rio)$/i;

export function supportsTruecolor(env: NodeJS.ProcessEnv = process.env): boolean {
  const colorterm = env.COLORTERM?.trim().toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return true;
  }
  if (env.WT_SESSION) {
    return true;
  }
  return env.TERM_PROGRAM?.trim() === "iTerm.app";
}

export function supportsHyperlinks(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NO_HYPERLINKS && env.NO_HYPERLINKS !== "0") {
    return false;
  }
  if (env.TERM === "dumb") {
    return false;
  }
  if (env.FORCE_HYPERLINK === "1") {
    return true;
  }
  if (env.WT_SESSION || env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || env.WEZTERM_EXECUTABLE) {
    return true;
  }
  const vte = Number(env.VTE_VERSION);
  if (Number.isFinite(vte) && vte >= 5000) {
    return true;
  }
  if (env.TERM_PROGRAM && OSC8_TERM_PROGRAMS.test(env.TERM_PROGRAM)) {
    return true;
  }
  return false;
}

export function isTmux(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TMUX?.trim());
}

export function isDumbTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TERM?.trim().toLowerCase() === "dumb";
}

export function wrapTmuxPassthrough(sequence: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isTmux(env)) {
    return sequence;
  }
  return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}
