/**
 * Whether a file at the top of an installed package holds licence text that has to ship with the
 * app: its own licence, or the notices of code bundled into it (`THIRD_PARTY_NOTICES`, as in Mermaid 13).
 */
export const isNoticeFile = (file) =>
  /^(licen[cs]e|copying|notice)([-_.]|$)|^third[-_]?party[-_]?(notice|licen[cs]e)/i.test(file);
