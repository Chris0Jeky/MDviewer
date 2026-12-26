/** Shiki's `colorReplacements`: by theme name, then by the theme's own colour in lower case. */
type ColorReplacements = Record<string, Record<string, string>>;

/**
 * Some themes draw comments fainter than 4.5:1 on their own background. Each is lifted, hue and saturation
 * kept, until it reaches that wherever we show it: the code block, the sepia paper and the source pane.
 * On the pages and in the PDF only those under 3:1 change; the rest stay as their authors made them.
 */
export const PAGE_COMMENTS: ColorReplacements = {
  "nord": { "#616e88": "#939eb2" }, // 2.4:1, the same dark block in every theme
  "min-light": { "#c2c3c5": "#6e6f73" }, // 1.8:1
  "one-light": { "#a0a1a7": "#6d6e76" }, // 2.5:1
};

export const SCREEN_COMMENTS: ColorReplacements = {
  ...PAGE_COMMENTS,
  "github-light": { "#6a737d": "#68707a" }, // 4.4:1 on sepia
  "catppuccin-latte": { "#7c7f93": "#686b7f" },
  "github-dark": { "#6a737d": "#89919b" },
  "min-dark": { "#6b737c": "#818992" },
  "one-dark-pro": { "#7f848e": "#90949d", "#5c6370": "#8e95a2" }, // the second: links in comments, and quotes
};
