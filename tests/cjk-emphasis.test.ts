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
    ["**价格:**100元，**数量**20个", ["strong 价格:", "strong 数量"]],
    ["请用**“甲”**和**“乙”**。", ["strong “甲”", "strong “乙”"]],
    ["使用Python**“装饰器”**，**注意**语法。", ["strong “装饰器”", "strong 注意"]],
    ["打开**/etc/hosts**文件，进入**src/**目录，用**.NET**写", ["strong /etc/hosts", "strong src/", "strong .NET"]],
    ["サーバー**(本番)**、コンピューター**[A]**を", ["strong (本番)", "strong [A]"]],
    ["**가격:**100원、좋아요~~^^ **수량**20개", ["strong 가격:", "strong 수량"]],
    ["**重要：*斜体*。**后面", ["strong 重要：<em>斜体</em>。"]],
  ])("reads %j", (text, expected) => {
    expect(marked(text)).toEqual(expected);
    expect(html(text)).not.toContain("**");
  });

  it.each(["面积=3*（4*5）", "2 ** 3 等于 8", "调用 f(**kwargs)，再试", "** 不是**", "**未结束。", "a**(b)**c", "**Note:**this", "snake__（x）__y", "匹配**/a和b/**的文件",
    "相关系数0.45**（p<0.01），回归系数0.32**（p<0.05）。", "系数为0.45**、0.32**和0.21*。",
    "注：*p<0.05，**p<0.01，***p<0.001。", "注：*、**、***分别表示10%、5%、1%", "张**、李**", "张**（女）和李**（男）",
    "네~~! 반가워요~~!", "ありがとう~~！またね~~！", "好的~~，谢谢~~！", "太棒了~~😀，加油~~😀", "正则「a**」与「b**」",
    "公式为2**n。例如：**n=3"])(
    "leaves %j as it was", (text) => expect(marked(text)).toEqual([]));

  it.each([
    ["使用**kwargs，**注意**顺序。", ["strong 注意"]],
    ["计算2**10，**注意**结果", ["strong 注意"]],
    ["李**先生，**您好**", ["strong 您好"]],
    ["证件110101********1234，**已验证**。", ["strong 已验证"]],
    ["匹配src/**/*.ts，**不包括**测试", ["strong 不包括"]],
  ])("keeps the bold words after a stray mark in %j", (text, expected) => expect(marked(text)).toEqual(expected));

  it("changes nothing in other text", () => {
    for (const text of ["**bold**text", "a **b** c", "*a* **b***c*", "**“Quoted”** text", "x**y**z"]) {
      expect(marked(text).length, text).toBeGreaterThan(0);
    }
  });

  it("takes time in step with the length", () => {
    for (const piece of ["**。", "**重：**请", "~~，", "**（", "重**“a”**", "***重。", "[**重：**请"]) {
      const md = createMarkdown(null, DEFAULT_SETTINGS);
      const started = performance.now();
      md.render(piece.repeat(8_000));
      expect(performance.now() - started, piece).toBeLessThan(3_000);
    }
  });
});
