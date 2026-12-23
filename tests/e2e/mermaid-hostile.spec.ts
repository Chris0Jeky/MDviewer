import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

/**
 * Diagrams written to escape the page, through the real Mermaid (tests/mermaid.test.ts mocks it): each
 * tries to turn the safe settings off, load something from outside, or run a script. A document must do
 * none of it. The host is invented and `.invalid` never resolves.
 */
const EVIL = "https://evil.example.invalid";
const DIAGRAMS: Record<string, string> = {
  "init directive": `%%{init: {"securityLevel":"loose","theme":"base","themeCSS":"*{background:url(${EVIL}/css)} .node rect{fill:url(${EVIL}/fill)}","fontFamily":"x;} @import url(${EVIL}/font);","themeVariables":{"primaryColor":"url(${EVIL}/var)","fontFamily":"url(${EVIL}/family)"},"flowchart":{"htmlLabels":true},"secure":[]}}%%\ngraph TD\nA["<img src=${EVIL}/label onerror=window.__ran=1>"]-->B`,
  "front matter": `---\nconfig:\n  securityLevel: loose\n  htmlLabels: true\n  themeCSS: "@import url(${EVIL}/matter)"\n---\ngraph TD\nA["<script>window.__ran=2</script>x"]-->B`,
  "links and styles": `graph TD\nA[Go]-->B\nclick A href "javascript:window.__ran=3" "tip"\nclick B call alert(1)\nstyle A fill:url(${EVIL}/style)\nclassDef x fill:url(${EVIL}/class),background:url(${EVIL}/background)\nclass B x`,
  "image shape": `flowchart TD\nA@{ img: "${EVIL}/shape.png", label: "L", w: 60, h: 60 }\nA-->B`,
  "Markdown label": `graph TD\nA["\`![x](${EVIL}/image) **b** [l](${EVIL}/link)\`"]-->B`,
  "C4 sprite": `C4Context\nPerson(a, "A", "d", $sprite="${EVIL}/sprite.png", $link="javascript:window.__ran=4")`,
  "sequence link": `sequenceDiagram\nparticipant A\nlink A: x @ javascript:window.__ran=5\nA->>A: <iframe src=${EVIL}/frame>`,
  "kanban ticket": `---\nconfig:\n  kanban:\n    ticketBaseUrl: "javascript:window.__ran=6//#TICKET#"\n---\nkanban\n todo[T]\n  a[Task]@{ ticket: 1 }`,
};

test("hostile diagrams load nothing, run nothing and leave no address behind", async ({ page }) => {
  const outside: string[] = [];
  const dialogs: string[] = [];
  page.on("request", request => { if (request.url().includes("evil.example")) outside.push(request.url()); });
  page.on("dialog", dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await page.goto("/");
  const markdown = Object.entries(DIAGRAMS).map(([name, code]) => `## ${name}\n\n\`\`\`mermaid\n${code}\n\`\`\`\n`).join("\n");
  await loadMarkdownIntoApp(page, `# Hostile\n\n${markdown}`, "hostile.md");
  await waitForPagination(page);

  // At least the plain flowcharts were really drawn, so the checks below looked at diagrams.
  expect(await page.locator("figure svg").count()).toBeGreaterThanOrEqual(4);
  const left = await page.evaluate(() => [...document.querySelectorAll("figure svg, figure svg *")].flatMap(node => [
    ...[...node.attributes].filter(({ name, value }) => /^on|evil\.example|javascript:/i.test(`${name}=${value}`) || /evil\.example|javascript:/i.test(value)).map(({ name, value }) => `${node.tagName} ${name}=${value}`),
    ...(/^(script|iframe|object|embed)$/i.test(node.tagName) ? [node.tagName] : []),
    ...(/^style$/i.test(node.tagName) && /evil\.example/.test(node.textContent ?? "") ? ["style text"] : []),
  ]));
  expect(left).toEqual([]);
  expect(outside).toEqual([]);
  expect(dialogs).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __ran?: number }).__ran)).toBeUndefined();
});
