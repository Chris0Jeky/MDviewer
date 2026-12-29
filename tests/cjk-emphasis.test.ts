import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";

const html = (text: string): string => renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), text).html.trim();
const marked = (text: string): string[] => [...html(text).matchAll(/<(strong|s|em)>(.*?)<\/\1>/g)].map(match => `${match[1]} ${match[2]}`);

describe("bold beside Chinese, Japanese and Korean", () => {
  it.each([
    ["**重要：**请注意", ["strong 重要："]],
    ["这是**“引用”**文字", ["strong “引用”"]],
    ["这是**`code`**文字", ["strong <code>code</code>"]],
    ["これは**「太字」**です。", ["strong 「太字」"]],
    ["한국어 **강조(중요)**입니다", ["strong 강조(중요)"]],
    ["~~删除。~~后", ["s 删除。"]],
    ["**A。**后**B：**和**C**", ["strong A。", "strong B：", "strong C"]],
    ["1. **步骤一：**打开(`a`)\n2. **步骤二：**关闭", ["strong 步骤一：", "strong 步骤二："]],
    ["**𠮷野家。**𠮷", ["strong 𠮷野家。"]],
    ["[**链接：**后](a.md)", ["strong 链接："]],
    ["***重点！***后", ["em <strong>重点！</strong>"]],
    ["**先**。**后**", ["strong 先", "strong 后"]],
  ])("reads %j", (text, expected) => {
    expect(marked(text)).toEqual(expected);
    expect(html(text)).not.toContain("**");
  });

  it.each(["面积=3*（4*5）", "2 ** 3 等于 8", "调用 f(**kwargs)，再试", "** 不是**", "**未结束。", "a**(b)**c", "**Note:**this", "snake__（x）__y", "匹配**/a和b/**的文件"])(
    "leaves %j as it was", (text) => expect(marked(text)).toEqual([]));

  it("changes nothing in other text", () => {
    for (const text of ["**bold**text", "a **b** c", "*a* **b***c*", "**“Quoted”** text", "x**y**z"]) {
      expect(marked(text).length, text).toBeGreaterThan(0);
    }
  });

  it("takes time in step with the length", () => {
    for (const piece of ["**。", "**重：**请", "~~，", "**（"]) {
      const started = performance.now();
      html(piece.repeat(8_000));
      expect(performance.now() - started, piece).toBeLessThan(3_000);
    }
  });
});
