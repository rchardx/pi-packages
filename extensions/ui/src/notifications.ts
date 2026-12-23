export type NotificationBody = "Ready for input" | "Question waiting" | "Run failed";

/** Use only known direct transports. Pi's program status is a separate protocol. */
export function notificationFormatter(project: string, env: NodeJS.ProcessEnv, tty: boolean) {
  const term = env.TERM?.toLowerCase() ?? "";
  if (
    !tty ||
    env.TMUX ||
    env.STY ||
    env.ZELLIJ ||
    env.WT_SESSION ||
    /^(?:screen|tmux|dumb|linux)/u.test(term)
  )
    return;

  // The title's plain project basename may still contain OSC 777 field delimiters.
  const label = project.replace(/[; ]+/gu, " ").trim() || "pi";
  const program = env.TERM_PROGRAM?.toLowerCase();
  if (program === "kitty" || (!program && (env.KITTY_WINDOW_ID || term === "xterm-kitty"))) {
    return (body: NotificationBody) =>
      `\u001b]99;i=pi:d=0:o=unfocused;${label}\u001b\\\u001b]99;i=pi:p=body;${body}\u001b\\`;
  }
  if (
    program === "ghostty" ||
    program === "wezterm" ||
    program === "iterm.app" ||
    (!program && (term === "xterm-ghostty" || env.WEZTERM_PANE || env.ITERM_SESSION_ID))
  ) {
    return (body: NotificationBody) => `\u001b]777;notify;${label};${body}\u0007`;
  }
}
