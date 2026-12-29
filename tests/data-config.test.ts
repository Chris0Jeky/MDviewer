import { describe, expect, it } from "vitest";
import { dataKindOf, prepare, toReadable } from "../src/data";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { DEFAULT_SETTINGS } from "../src/app/settings";

const md = createMarkdown(null, DEFAULT_SETTINGS);
function rendered(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, markdown).html;
  return root;
}
function sizeOf(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
interface Row { key: string; value: string; masked: boolean; details: HTMLDetailsElement | null; html: string }
function tableRows(root: Element): Row[][] {
  return [...root.querySelectorAll("table")].map(table => [...table.querySelectorAll("tbody tr")].map(tr => {
    const cells = [...tr.querySelectorAll("td")];
    const cell = cells[1];
    const details = cell?.querySelector("details") ?? null;
    return {
      key: cells[0]?.textContent ?? "",
      value: cell?.textContent ?? "",
      masked: details !== null,
      details,
      html: cell?.innerHTML ?? "",
    };
  }));
}

describe("config file readable view (D7)", () => {
  it("opens .env, .ini, .properties and .conf as the config kind, case-insensitively", async () => {
    expect([".env", "a.env", "A.ENV", "settings.ini", "app.properties", "service.conf"].map(dataKindOf))
      .toEqual(["config", "config", "config", "config", "config", "config"]);
    expect(["a.json", "a.yaml", "a.toml", "a.ts", "a.md", "a.svg"].map(dataKindOf))
      .toEqual(["json", "yaml", "toml", "code", null, null]);
    await expect(prepare("config")).resolves.toBeUndefined();
  });

  it("renders .env entries, export, quotes, escapes and comments, keeping secret values closed", () => {
    const source = [
      "# local settings",
      "export PORT=8080 # default",
      "APP_NAME=\"Demo \\\"App\\\"\\nNext\"",
      "SINGLE='raw \\n value'",
      "EMPTY=",
      "API_KEY=super-secret-value",
      "PASSWORD=\"hidden # not a comment\"",
      "DATABASE_URL=postgres://user:pw@db/app",
      "",
    ].join("\n");
    const view = toReadable(source, "config", { fileName: ".env" });
    expect(view.problems).toEqual([]);
    expect(view.truncated).toBe(false);
    expect(view.markdown).toContain(`ENV \u00b7 ${sizeOf(source)} \u00b7 7 entries \u00b7 1 comment`);
    expect(view.markdown).toContain("| Key | Value |");
    expect(view.markdown).toContain("| --- | --- |");
    expect((view.markdown.match(/<details><summary>Show value<\/summary>/g) ?? [])).toHaveLength(3);

    const root = rendered(view.markdown);
    expect(root.querySelector("h1")?.textContent).toBe(".env");
    const rows = tableRows(root);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.map(row => row.key)).toEqual(["PORT", "APP_NAME", "SINGLE", "EMPTY", "API_KEY", "PASSWORD", "DATABASE_URL"]);
    expect(rows[0]!.map(row => row.masked)).toEqual([false, false, false, false, true, true, true]);
    expect(rows[0]![0]!.value).toBe("8080");
    expect(rows[0]![1]!.html).toContain("Demo \"App\"<br>Next");
    expect(rows[0]![2]!.value).toBe("raw \\n value");
    expect(rows[0]![3]!.value).toBe("(empty)");
    expect(rows[0]![4]!.value).toBe("Show valuesuper-secret-value");
    expect(rows[0]![5]!.value).toBe("Show valuehidden # not a comment");
    expect(rows[0]![6]!.value).toBe("Show valuepostgres://user:pw@db/app");
    const details = [...root.querySelectorAll("details")];
    expect(details.map(node => node.querySelector("summary")?.textContent)).toEqual(["Show value", "Show value", "Show value"]);
    expect(details.every(node => !node.hasAttribute("open"))).toBe(true);
  });

  it("treats a # after whitespace following = as a comment, and keeps KEY=#value literal", () => {
    const source = "COMMENTED= # default\nLITERAL=#keep\nTAB=\t# also comment\nSPACED=  value # note\n";
    const view = toReadable(source, "config", { fileName: ".env" });
    expect(view.problems).toEqual([]);
    const rows = tableRows(rendered(view.markdown))[0]!;
    expect(rows.map(row => [row.key, row.value])).toEqual([
      ["COMMENTED", "(empty)"],
      ["LITERAL", "#keep"],
      ["TAB", "(empty)"],
      ["SPACED", "value"],
    ]);
  });

  it("renders INI sections, separators and comments, and counts empty named sections", () => {
    const source = [
      "; app settings",
      "root = yes",
      "[server]",
      "host: localhost",
      "port = 8080",
      "motd Welcome home",
      "[client]",
      "client_secret = s3cr3t",
      "[empty]",
      "# trailing",
    ].join("\n");
    const view = toReadable(source, "config", { fileName: "app.ini" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain(`INI \u00b7 ${sizeOf(source)} \u00b7 3 sections \u00b7 5 entries \u00b7 2 comments`);
    const root = rendered(view.markdown);
    expect([...root.querySelectorAll("h2")].map(node => node.textContent)).toEqual(["server", "client"]);
    const tables = tableRows(root);
    expect(tables).toHaveLength(3);
    expect(tables[0]!.map(row => [row.key, row.value])).toEqual([["root", "yes"]]);
    expect(tables[1]!.map(row => [row.key, row.value, row.masked])).toEqual([
      ["host", "localhost", false],
      ["port", "8080", false],
      ["motd", "Welcome home", false],
    ]);
    expect(tables[2]!.map(row => [row.key, row.value, row.masked])).toEqual([["client_secret", "Show values3cr3t", true]]);
  });

  it("follows .properties continuations, escapes and ! comments", () => {
    const source = [
      "! credentials and names",
      "greeting = Hello \\",
      "    World",
      "unicode = caf\\u00e9",
      "path = C:\\\\temp\\\\file",
      "flag:true",
      "empty",
      "escaped\\ name = value\\ with\\ spaces",
    ].join("\n");
    const view = toReadable(source, "config", { fileName: "app.properties" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain(`Properties \u00b7 ${sizeOf(source)} \u00b7 6 entries \u00b7 1 comment`);
    const root = rendered(view.markdown);
    const tables = tableRows(root);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.map(row => [row.key, row.value])).toEqual([
      ["greeting", "Hello World"],
      ["unicode", "caf\u00e9"],
      ["path", "C:\\temp\\file"],
      ["flag", "true"],
      ["empty", "(empty)"],
      ["escaped name", "value with spaces"],
    ]);
  });

  it("renders .conf with section headings and whitespace separators", () => {
    const source = "# server defaults\nlisten 8080\nhost = example.test\n[limits]\nmax_body 10m\nbroken\n";
    const view = toReadable(source, "config", { fileName: "service.conf" });
    expect(view.markdown).toContain(`Conf \u00b7 ${sizeOf(source)} \u00b7 1 section \u00b7 3 entries \u00b7 1 comment \u00b7 1 not valid`);
    expect(view.problems).toEqual([{ message: "Expected key = value, key: value or key value.", line: 6, column: 1 }]);
    expect(view.markdown).toContain("## Problems");
    const root = rendered(view.markdown);
    expect([...root.querySelectorAll("h2")].map(node => node.textContent)).toEqual(["limits", "Problems"]);
    const tables = tableRows(root);
    expect(tables).toHaveLength(2);
    expect(tables[0]!.map(row => [row.key, row.value])).toEqual([["listen", "8080"], ["host", "example.test"]]);
    expect(tables[1]!.map(row => [row.key, row.value])).toEqual([["max_body", "10m"]]);
  });

  it("masks secret-like keys by token and leaves ordinary keys visible", () => {
    const maskedKeys = ["password", "dbPassword", "passwd", "pwd", "secret", "clientSecret", "token", "refresh_token",
      "api_key", "apiKey", "APIKey", "APP_KEY", "STRIPE_KEY", "SSL_KEY", "TLS_KEY", "access.key", "privateKey", "auth", "auth_token", "authorization", "cookie",
      "sessionId", "session_id", "dsn", "key", "bearer", "credential"];
    const visibleKeys = ["keyboard", "monkey", "author", "passenger", "sort_key", "public_key", "MAX_TOKENS", "TOKENIZER", "SECRETARY_NAME", "port", "host"];
    const source = [...maskedKeys, ...visibleKeys].map(key => `${key} = value-${key}`).join("\n");
    const view = toReadable(source, "config", { fileName: "secrets.ini" });
    expect(view.problems).toEqual([]);
    const root = rendered(view.markdown);
    const rows = tableRows(root)[0]!;
    expect(rows).toHaveLength(maskedKeys.length + visibleKeys.length);
    for (const row of rows) {
      const expectedMasked = maskedKeys.includes(row.key);
      expect(row.masked, row.key).toBe(expectedMasked);
      expect(row.value, row.key).toBe(expectedMasked ? `Show valuevalue-${row.key}` : `value-${row.key}`);
    }
    expect(root.querySelectorAll("details")).toHaveLength(maskedKeys.length);
    expect([...root.querySelectorAll("details")].every(node => !node.hasAttribute("open"))).toBe(true);
  });

  it("masks connection values with credentials even under ordinary key names", () => {
    const source = [
      "DATABASE_URL=postgres://user:pw@db/app",
      "REDIS_URL=redis://:secret@cache:6379",
      "MONGODB_URI=mongodb+srv://admin:pw@mongo/app",
      "PUBLIC_URL=https://example.com/path",
      "GIT_REMOTE=git@example.com:org/repo.git",
      "EMPTY_URL=https://example.com/@user",
      "SUPPORT_URL=https://example.com?email=a@b",
    ].join("\n");
    const view = toReadable(source, "config", { fileName: ".env" });
    expect(view.problems).toEqual([]);
    const rows = tableRows(rendered(view.markdown))[0]!;
    expect(rows.map(row => row.masked)).toEqual([true, true, true, false, false, false, false]);
    expect(rows[3]!.value).toBe("https://example.com/path");
    expect(rows[4]!.value).toBe("git@example.com:org/repo.git");
    expect(rows[5]!.value).toBe("https://example.com/@user");
    expect(rows[6]!.value).toBe("https://example.com?email=a@b");
  });

  it("parses whitespace-separated INI/conf values containing = and :", () => {
    const source = "url http://example.com\nhost localhost:8080\nargs --mode=prod\nspaced = with=equals:colon\n";
    const view = toReadable(source, "config", { fileName: "app.conf" });
    expect(view.problems).toEqual([]);
    const rows = tableRows(rendered(view.markdown))[0]!;
    expect(rows.map(row => [row.key, row.value])).toEqual([
      ["url", "http://example.com"],
      ["host", "localhost:8080"],
      ["args", "--mode=prod"],
      ["spaced", "with=equals:colon"],
    ]);
  });

  it("escapes hostile keys, values and section names so data cannot create Markdown or HTML", () => {
    const source = [
      "[<img src=x onerror=alert(1)>]",
      "<script>alert(2)</script> = **not bold** <b>raw</b>",
      "pipe = a | b | `code`",
      "secret_value = <details open><summary>Fake</summary>bad</details>",
      "justoneword",
    ].join("\n");
    const view = toReadable(source, "config", { fileName: "evil <img>.ini" });
    expect(view.problems).toEqual([{ message: "Expected key = value, key: value or key value.", line: 5, column: 1 }]);
    expect(view.markdown).toContain("1 not valid");
    const root = rendered(view.markdown);
    expect(root.querySelectorAll("script, img, b, i")).toHaveLength(0);
    expect(root.querySelector("h1")?.textContent).toBe("evil <img>.ini");
    expect([...root.querySelectorAll("h2")].map(node => node.textContent)).toEqual([
      "<img src=x onerror=alert(1)>", "Problems",
    ]);
    expect(root.querySelectorAll("strong")).toHaveLength(0);
    const rows = tableRows(root)[0]!;
    expect(rows.map(row => row.key)).toEqual([
      "<script>alert(2)</script>", "pipe", "secret_value",
    ]);
    expect(rows[0]!.value).toBe("**not bold** <b>raw</b>");
    expect(rows[1]!.value).toBe("a | b | `code`");
    expect(rows[1]!.masked).toBe(false);
    expect(rows[2]!.masked).toBe(true);
    expect(rows[2]!.value).toBe("Show value<details open><summary>Fake</summary>bad</details>");
    const details = [...root.querySelectorAll("details")];
    expect(details).toHaveLength(1);
    expect(details[0]!.hasAttribute("open")).toBe(false);
    expect(details[0]!.textContent).toBe("Show value<details open><summary>Fake</summary>bad</details>");
  });

  it("reports malformed lines with line and column beside valid entries, capping the list", () => {
    const source = "GOOD=1\nNO_SEPARATOR\n1BAD=2\nEMPTY_KEY=\n=missing\n";
    const view = toReadable(source, "config", { fileName: ".env" });
    expect(view.problems).toEqual([
      { message: "Expected KEY=VALUE.", line: 2, column: 1 },
      { message: "Invalid variable name: use letters, digits and underscores, not starting with a digit.", line: 3, column: 1 },
      { message: "Key name is missing.", line: 5, column: 1 },
    ]);
    expect(view.markdown).toContain(`ENV \u00b7 ${sizeOf(source)} \u00b7 2 entries \u00b7 3 not valid`);
    expect(view.markdown).toContain("## Problems");
    const root = rendered(view.markdown);
    const rows = tableRows(root)[0]!;
    expect(rows.map(row => [row.key, row.value])).toEqual([["GOOD", "1"], ["EMPTY_KEY", "(empty)"]]);
    const problems = [...root.querySelectorAll("ul li")].map(node => node.textContent);
    expect(problems).toEqual([
      "Line 2, column 1: Expected KEY=VALUE.",
      "Line 3, column 1: Invalid variable name: use letters, digits and underscores, not starting with a digit.",
      "Line 5, column 1: Key name is missing.",
    ]);

    const many = ["ok = 1", ...Array.from({ length: 105 }, (_, index) => `broken${index}`)].join("\n");
    const capped = toReadable(many, "config", { fileName: "broken.ini" });
    expect(capped.problems).toHaveLength(100);
    expect((capped.markdown.match(/^- Line /gm) ?? [])).toHaveLength(100);
    expect(capped.markdown).toContain("Showing the first 100 of 105 problems.");
  });

  it("reports quoting problems in .env and invalid escapes in .properties", () => {
    const env = "A=\"unterminated\nB=\"ok\" trailing\nC=ok\n";
    const envView = toReadable(env, "config", { fileName: ".env" });
    expect(envView.problems).toEqual([
      { message: "Unterminated quoted value.", line: 1, column: 3 },
      { message: "Unexpected text after quoted value.", line: 2, column: 8 },
    ]);
    expect(envView.markdown).toContain("| C | ok |");

    const trailing = toReadable("broken   \nbroken\t\nkey=ok\n", "config", { fileName: "trail.ini" });
    expect(trailing.problems.map(problem => problem.line)).toEqual([1, 2]);
    expect(trailing.markdown).toContain("1 entry");
    expect(rendered(trailing.markdown).querySelector("table")?.textContent).toContain("key");

    const unterminated = `PEM="\n${Array.from({ length: 20_000 }, (_, index) => `line${index}==`).join("\n")}\n`;
    const started = performance.now();
    const unterminatedView = toReadable(unterminated, "config", { fileName: "pem.env" });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(unterminatedView.problems[0]!.message).toContain("Unterminated quoted value");

    const properties = "ok = fine\nbad = \\u12zz\n";
    const propsView = toReadable(properties, "config", { fileName: "x.properties" });
    expect(propsView.problems).toEqual([{ message: "Invalid \\u escape.", line: 2, column: 7 }]);
    expect(propsView.markdown).toContain("| ok | fine |");

    const continued = "ok = fine\nbad = ok \\\n  \\u12zz\n";
    const continuedView = toReadable(continued, "config", { fileName: "x.properties" });
    expect(continuedView.problems).toEqual([{ message: "Invalid \\u escape.", line: 3, column: 3 }]);
  });

  it("reads multiline quoted .env values and redacts secrets in the invalid fallback", () => {
    const pem = [
      "PRIVATE_KEY=\"-----BEGIN PRIVATE KEY-----",
      "MIIEsecretbase64line",
      "-----END PRIVATE KEY-----\"",
      "NAME=ok",
      "",
    ].join("\n");
    const view = toReadable(pem, "config", { fileName: ".env" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("2 entries");
    const root = rendered(view.markdown);
    const rows = tableRows(root)[0]!;
    expect(rows.map(row => [row.key, row.masked])).toEqual([["PRIVATE_KEY", true], ["NAME", false]]);
    expect(rows[0]!.details?.textContent ?? "").toContain("MIIEsecretbase64line");
    expect(rows[0]!.details?.hasAttribute("open")).toBe(false);

    const bad = 'PASSWORD="super-secret-value\n';
    const badView = toReadable(bad, "config", { fileName: ".env" });
    expect(badView.problems[0]!.message).toContain("Unterminated quoted value");
    expect(badView.markdown).not.toContain("super-secret-value");
    expect(badView.markdown).toContain("<redacted>");

    const badPem = 'PASSWORD="-----BEGIN\nSECRETCONTINUATION\n';
    const badPemView = toReadable(badPem, "config", { fileName: ".env" });
    expect(badPemView.markdown).not.toContain("SECRETCONTINUATION");
    expect(badPemView.markdown).not.toContain("BEGIN");

    const multilineBad = 'A="line1\nline2" trailing\n';
    const multilineBadView = toReadable(multilineBad, "config", { fileName: ".env" });
    expect(multilineBadView.problems).toEqual([
      { message: "Unexpected text after quoted value.", line: 2, column: 8 },
    ]);

    const badProperties = "secret.value = \\u12zz top-secret \\\ncontinued-secret\n";
    const badPropertiesView = toReadable(badProperties, "config", { fileName: "app.properties" });
    expect(badPropertiesView.problems).toEqual([{ message: "Invalid \\u escape.", line: 1, column: 16 }]);
    expect(badPropertiesView.markdown).not.toContain("top-secret");
    expect(badPropertiesView.markdown).not.toContain("continued-secret");
    expect(badPropertiesView.markdown).toContain("<redacted>");

    const script = 'SCRIPT="echo start\nX=1\necho done"\nNAME=ok\n';
    const scriptView = toReadable(script, "config", { fileName: ".env" });
    expect(scriptView.problems).toEqual([]);
    const scriptRows = tableRows(rendered(scriptView.markdown))[0]!;
    expect(scriptRows.map(row => row.key)).toEqual(["SCRIPT", "NAME"]);
    expect(scriptRows[0]!.value).toContain("X=1");

    const scriptClose = 'SCRIPT="echo start\nX=1"\nNAME=ok\n';
    const scriptCloseView = toReadable(scriptClose, "config", { fileName: ".env" });
    expect(scriptCloseView.problems).toEqual([]);
    const scriptCloseRows = tableRows(rendered(scriptCloseView.markdown))[0]!;
    expect(scriptCloseRows.map(row => row.key)).toEqual(["SCRIPT", "NAME"]);
    expect(scriptCloseRows[0]!.value).toContain("X=1");

    const scriptCloseAfterAssignment = 'SCRIPT="echo start\nY=2\nX=1"\nNAME=ok\n';
    const scriptCloseAfterView = toReadable(scriptCloseAfterAssignment, "config", { fileName: ".env" });
    expect(scriptCloseAfterView.problems).toEqual([]);
    const scriptCloseAfterRows = tableRows(rendered(scriptCloseAfterView.markdown))[0]!;
    expect(scriptCloseAfterRows.map(row => row.key)).toEqual(["SCRIPT", "NAME"]);
    expect(scriptCloseAfterRows[0]!.value).toContain("Y=2");
    expect(scriptCloseAfterRows[0]!.value).toContain("X=1");

    const manyQuoted = Array.from({ length: 16_000 }, (_, index) => `K${index}="start\nend"`).join("\n");
    const quotedStarted = performance.now();
    const manyQuotedView = toReadable(manyQuoted, "config", { fileName: "many.env" });
    expect(performance.now() - quotedStarted).toBeLessThan(2000);
    expect(manyQuotedView.problems).toEqual([]);
    expect(manyQuotedView.markdown).toContain("16,000 entries");

    const envLeak = [
      "MY-PASSWORD=super-secret",
      "1PASSWORD=second-secret",
      "note PASSWORD=third-secret",
      "# PASSWORD=fourth-secret",
      '"PASSWORD"=fifth-secret',
      "PASSWORD! = sixth-secret",
      "PASSWORD$=seventh-secret",
      "(PASSWORD)=eighth-secret",
      "broken",
    ].join("\n");
    const envLeakView = toReadable(envLeak, "config", { fileName: ".env" });
    expect(envLeakView.markdown).not.toMatch(/super-secret|second-secret|third-secret|fourth-secret|fifth-secret|sixth-secret|seventh-secret|eighth-secret/);
    expect(envLeakView.markdown).toContain("<redacted>");

    const iniLeak = "# PASSWORD=ini-secret\n# DATABASE_URL=postgres://user:pw@host/db\nbroken\n";
    const iniLeakView = toReadable(iniLeak, "config", { fileName: "app.ini" });
    expect(iniLeakView.markdown).not.toContain("ini-secret");
    expect(iniLeakView.markdown).not.toContain("user:pw");
    expect(iniLeakView.markdown).toContain("<redacted>");

    for (const header of ["[PASSWORD=secret-section]", "[PASSWORD: section-secret]"]) {
      const sectionView = toReadable(`${header}\nbroken\n`, "config", { fileName: "section.ini" });
      expect(sectionView.markdown).not.toMatch(/secret-section|section-secret/);
      expect(sectionView.markdown).toContain("<redacted>");
    }

    const propertiesLeak = "# PASSWORD=prop-secret\n=badkey\n";
    const propertiesLeakView = toReadable(propertiesLeak, "config", { fileName: "app.properties" });
    expect(propertiesLeakView.markdown).not.toContain("prop-secret");
    expect(propertiesLeakView.markdown).toContain("<redacted>");

    const loose = [
      "PASSWORD: colon-secret",
      "PASSWORD space-secret",
      "DATABASE URL = postgres://user:pw@host/db",
      "# DATABASE_URL=postgres://user:pw@host/db",
      "broken",
    ].join("\n");
    const looseView = toReadable(loose, "config", { fileName: ".env" });
    expect(looseView.markdown).not.toContain("colon-secret");
    expect(looseView.markdown).not.toContain("space-secret");
    expect(looseView.markdown).not.toContain("user:pw");
    expect(looseView.markdown).toContain("<redacted>");
  });

  it("treats a file with no valid entry as an invalid document and shows the raw text", () => {
    for (const [name, text, message, line, column] of [
      [".env", "not an assignment\n", "Expected KEY=VALUE.", 1, 1],
      ["config.ini", "```\n<script>x</script>\n", "Expected key = value, key: value or key value.", 1, 1],
      ["bad.properties", "=no key\n", "Key name is missing.", 1, 1],
      ["empty-section.ini", "[]\n", "Section name is empty.", 1, 2],
    ] as const) {
      const view = toReadable(text, "config", { fileName: name });
      expect(view.truncated).toBe(false);
      expect(view.problems[0]).toEqual({ message, line, column });
      expect(view.markdown).toContain("invalid document");
      expect(view.markdown).toContain(`Line ${line}, column ${column}:`);
      const root = rendered(view.markdown);
      expect(root.querySelectorAll("script")).toHaveLength(0);
      expect(root.querySelector("pre")?.textContent).toContain(text.trimEnd());
    }
    const empty = toReadable("", "config", { fileName: ".env" });
    expect(empty.problems).toEqual([]);
    expect(empty.markdown).toContain("ENV \u00b7 0 B \u00b7 0 entries");
  });

  it("bounds shown entries with maxRecords and the value budget", () => {
    const many = Array.from({ length: 5 }, (_, index) => `KEY_${index}=value_${index}`).join("\n");
    const limited = toReadable(many, "config", { fileName: ".env", maxRecords: 2 });
    expect(limited.truncated).toBe(true);
    expect(limited.markdown).toContain("Showing 2 of 5 entries.");
    const rows = tableRows(rendered(limited.markdown))[0]!;
    expect(rows.map(row => row.key)).toEqual(["KEY_0", "KEY_1"]);
    expect(limited.problems).toEqual([]);

    const tight = toReadable(many, "config", { fileName: ".env", maxValues: 4 });
    expect(tight.truncated).toBe(true);
    expect(tight.markdown).toContain("Showing 2 of 5 entries.");
    expect(tight.markdown).not.toContain("## Problems");
    expect(tableRows(rendered(tight.markdown))[0]).toHaveLength(2);

    const sectioned = toReadable("[a]\nx=1\n[b]\ny=2\n[c]\nz=3\n", "config", { fileName: "a.ini", maxRecords: 2 });
    expect(sectioned.truncated).toBe(true);
    expect(sectioned.markdown).toContain("Showing 2 of 3 entries.");
    const root = rendered(sectioned.markdown);
    expect([...root.querySelectorAll("h2")].map(node => node.textContent)).toEqual(["a", "b"]);

    const manyEntries = Array.from({ length: 3_000 }, (_, index) => `k${index} = ${index}`).join("\n");
    const bounded = toReadable(manyEntries, "config", { fileName: "many.ini" });
    expect(bounded.truncated).toBe(true);
    expect(bounded.markdown).toContain("Showing 500 of 3,000 entries.");
    expect(bounded.markdown.split("\n").filter(line => line.startsWith("| k"))).toHaveLength(500);
  });

  it("handles a long hostile line in linear time", () => {
    const long = `PORT=${" ".repeat(100_000)}value${" ".repeat(100_000)}`;
    const started = performance.now();
    const view = toReadable(long, "config", { fileName: ".env" });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(view.problems).toEqual([]);
    const rows = tableRows(rendered(view.markdown))[0]!;
    expect(rows.map(row => [row.key, row.value])).toEqual([["PORT", "value"]]);
  });

  it("stays linear on 1 MB hostile keys, values and fallback tokens (#419 review)", () => {
    // Each input defeated a backtracking regex: an uppercase run (camelCase split), a letter run
    // with no `://` (URL credentials) and a token with no separator (fallback key scan). Timing
    // 64 KB against 1 MB keeps the check independent of runner speed: linear work grows about
    // 16x, quadratic 256x. Runners measured up to 32x (large strings cost the collector more), so 48x
    // leaves room for that while a quadratic term even on 1/32 of the input (67x) still fails.
    const cases: Array<[string, string, (size: number) => string]> = [
      ["uppercase .env key", ".env", size => `${"A".repeat(size)}=1`],
      ["uppercase .ini key", "a.ini", size => `${"A".repeat(size)} = 1`],
      ["letters without :// in a value", ".env", size => `X=${"a".repeat(size)}`],
      ["invalid .env key falls back", ".env", size => `1${"a".repeat(size)}`],
      ["one fallback token", "a.properties", size => `${"a".repeat(size)}\\uZZZZ`],
      ["many schemes", "a.conf", size => `x = ${"a://".repeat(size / 4)}`],
      ["webhook-like path", ".env", size => `X=hooks.slack.com/${"a".repeat(size)}`],
      // Joining continuations by re-slicing the joined text copied it once per line.
      ["continued .properties lines", "a.properties", size => `${"a\\\n".repeat(Math.floor(size / 3))}\\uZZZZ`],
      // A trailing run checked on the joined text grew by two backslashes per line.
      ["backslash-only continuation lines", "a.properties", size => `${"\\\\\\\n".repeat(Math.floor(size / 4))}\\uZZZZ`],
    ];
    for (const [label, fileName, make] of cases) {
      // The fastest of five runs: one sample of a ~40 ms parse is at the mercy of a GC pause
      // or a busy runner (one 256 KB sample once read 44 ms against 361 ms for 1 MB, 8.3x). A
      // pause only ever adds time, so the minimum is the steadiest estimate of the real cost.
      const time = (size: number): number => {
        const text = make(size);
        let best = Infinity;
        for (let run = 0; run < 5; run++) {
          const started = performance.now();
          toReadable(text, "config", { fileName });
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      time(16 * 1024);
      const small = time(64 * 1024);
      const large = time(1024 * 1024);
      const note = `${label}: 64 KB ${Math.round(small)} ms, 1 MB ${Math.round(large)} ms`;
      expect(large / Math.max(small, 1), note).toBeLessThan(48);
      expect(large, note).toBeLessThan(5000);
    }
  }, 120_000);

  it("never echoes a secret in problems or the fallback (#419 review)", () => {
    const leaks = (view: { markdown: string; problems: unknown }, secrets: string[]): void => {
      const all = `${view.markdown}\n${JSON.stringify(view.problems)}`;
      for (const secret of secrets) expect(all, secret).not.toContain(secret);
    };
    // Everything before the first `=` became the "key" of an invalid name, and was echoed.
    const env = "API_TOKEN: dGhpcyBzZWNyZXQ=\nPASSWORD hunter2=extra\n";
    const fallback = toReadable(env, "config", { fileName: ".env" });
    expect(fallback.problems.length).toBeGreaterThan(0);
    leaks(fallback, ["dGhpcyBzZWNyZXQ", "hunter2"]);
    const beside = toReadable(`OK=1\n${env}`, "config", { fileName: ".env" });
    expect(beside.markdown).toContain("## Problems");
    leaks(beside, ["dGhpcyBzZWNyZXQ", "hunter2"]);

    // A continued .properties key is still a password in the fallback (a bad escape forces it).
    // No valid line, so the redacted fallback is what is shown (a valid line would bypass it).
    const continued = toReadable("pass\\\n    word=hunter2\\uZZZZ\n", "config", { fileName: "a.properties" });
    expect(continued.markdown).toContain("invalid document");
    leaks(continued, ["hunter2"]);
    // A URL password split by a continuation is masked on the joined line, not per physical line.
    const splitUrl = toReadable("url=https://user:hunter\\\n2@host\\uZZZZ\n", "config", { fileName: "a.properties" });
    expect(splitUrl.markdown).toContain("invalid document");
    leaks(splitUrl, ["hunter", "user:"]);
    // A continued comment line stays a comment; the next line is read on its own.
    const comment = toReadable("# note \\\npassword=hunter2\\uZZZZ\n", "config", { fileName: "a.properties" });
    leaks(comment, ["hunter2"]);
    expect(comment.markdown).toContain("# note");

    // URL passwords holding `/`, `?`, `#` or `@`, in the fallback (no valid name, so all raw).
    const urls = "1A=postgres://u:pa/ss@db.example/app\n1B=redis://u:p?ss@cache.example\n" +
      "1C=amqp://u:p#ss@mq.example\n1D=mongodb://u:p@ss@db.example\n";
    const urlView = toReadable(urls, "config", { fileName: ".env" });
    expect(urlView.markdown).toContain("invalid document");
    leaks(urlView, ["pa/ss", "p?ss", "p#ss", "p@ss", "u:p"]);
    expect(urlView.markdown).toContain("postgres://<redacted>@db.example/app");
    // A password fragment that looks like `key=` must not end the URL early: the segment scan
    // used to cut at `hunter2-token=` (a "token" key) before the `@`, so URL masking never ran.
    const fragment = toReadable("BAD URL=https://user:hunter2-token=abc@host\n", "config", { fileName: ".env" });
    expect(fragment.markdown).toContain("invalid document");
    leaks(fragment, ["hunter2", "abc@"]);
    // A secret key inside a value-secret span: the webhook path stops at the quote, so skipping
    // the overlapping `TOKEN` key left `"hunter2"` after the span in clear.
    const inSpan = toReadable('BAD URL=https://hooks.slack.com/services/x;TOKEN="hunter2"\n', "config", { fileName: ".env" });
    expect(inSpan.markdown).toContain("invalid document");
    leaks(inSpan, ["hunter2"]);
  });

  it("masks more secret names and secret-bearing values (#419 review)", () => {
    const source = [
      "requirepass = r1", "masterauth = m1", "psk = p1", "GITHUB_PAT = g1",
      "hook = https://hooks.slack.com/services/T000/B000/XXXXSECRET",
      "conn = Server=db;User Id=app;Password=conn-secret;Database=x",
      "db = postgres://u:pa/ss@db.example/app",
      "mail = https://host.example/path?mail=a@b.example",
      "port = 8080",
    ].join("\n");
    const rows = tableRows(rendered(toReadable(source, "config", { fileName: "a.conf" }).markdown))[0]!;
    expect(rows.filter(row => row.masked).map(row => row.key)).toEqual([
      "requirepass", "masterauth", "psk", "GITHUB_PAT", "hook", "conn", "db",
    ]);
    // An `@` in a query string is not userinfo.
    expect(rows.find(row => row.key === "mail")?.masked).toBe(false);
    // In raw fallback text (no valid name), only the secret part of a value is masked.
    const raw = [
      "1hook=https://hooks.slack.com/services/T000/B000/XXXXSECRET",
      "1conn=Server=db;User Id=app;Password=conn-secret;Database=x",
      "1mail=https://host.example/path?mail=a@b.example",
    ].join("\n");
    const fallback = toReadable(raw, "config", { fileName: ".env" }).markdown;
    expect(fallback).toContain("invalid document");
    expect(fallback).not.toContain("XXXXSECRET");
    expect(fallback).not.toContain("conn-secret");
    // A secret-looking key hides the rest of its line; what comes before it stays readable.
    expect(fallback).toContain("1conn=Server=db;User Id=app;Password=<redacted>");
    expect(fallback).toContain("https://hooks.slack.com/<redacted>");
    expect(fallback).toContain("mail=a@b.example");
  });
});

describe("an nginx or Apache .conf file is code", () => {
  const conf = (source: string, options = {}) => toReadable(source, "config", { fileName: "site.conf", ...options });
  const code = (source: string): string => rendered(conf(source).markdown).querySelector("pre code")!.textContent!.trimEnd();
  /** `body` inside a server block that is plainly nginx. */
  const server = (body: string): string => `server {\nlisten 80;\nroot /srv;\nindex a b;\ntcp_nopush on;\n${body}\n}\nserver_tokens off;\n`;
  /** The same lines as a table, less the values behind a closed "Show value". Not indented: in an INI file that continues a value. */
  const table = (source: string): string => {
    const root = rendered(toReadable(source.replace(/^[^\S\n]+/gm, ""), "config", { fileName: "site.ini", maxRecords: 1e5 }).markdown);
    root.querySelectorAll("details").forEach(e => { e.remove(); });
    return root.textContent!;
  };

  it("shows it as written, without comments, not as a table with every } a problem", () => {
    const nginx = "# front end\nserver {\n  listen 80;\n  location /auth/ {\n    root /var/www; # files\n    internal;\n  }\n}\n";
    const view = conf(nginx);
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain(`Conf \u00b7 ${sizeOf(nginx)} \u00b7 8 lines \u00b7 2 comments not shown (see Edit)\n\n\`\`\`nginx\n`);
    expect(code(nginx)).toBe("server {\n  listen 80;\n  location /auth/ {\n    root /var/www; # <not shown>\n    internal;\n  }\n}");
    expect(rendered(view.markdown).querySelector("table")).toBeNull();
    const apache = "<VirtualHost *:80>\n  ServerName example.test\n  <Directory \"/var/www\">\n    Options -Indexes\n  </Directory>\n</VirtualHost>\n";
    expect(code(apache)).toBe(apache.trimEnd());
  });

  it("reads an nginx file whose braces stand on their own lines", () => {
    const nginx = "http\n{\n  server\n  {\n    listen 80;\n    location /\n    {\n      root /srv;\n      index a b;\n    }\n  }\n}\n";
    expect(conf(nginx).markdown).toContain("```nginx\n");
    expect(code(nginx)).toBe(nginx.trimEnd());
    // Only a block's own name stands alone: any other word there may be a value.
    expect(code(nginx.replace("index a b;", "index a b;\n      hunter2\n      {\n      }\n      server\n      x y;"))).toContain(
      "index a b;\n      <redacted>\n      {\n      }\n      <redacted>\n");
  });

  it("leaves every other format a table", () => {
    for (const source of ['<!DOCTYPE busconfig PUBLIC "x">\n<busconfig>\n  <type>session</type>\n  <limit name="reply_timeout">5</limit>\n</busconfig>\n', // D-Bus
      '\ufeff<?xml version="1.0"?>\n<!-- limits -->\n<x>\n  <limit name="a">\n  </limit>\n</x>\n',
      "listen 8080\nmatch = a{\n", "a = <b>\nhost = x\n", "[s]\nk = {}\n",
      'http {\n  server {\n    password = """one\nhunter2"""\n    tokens = [\n      "hunter2"\n    ]\n  }\n}\n', // HOCON
      "client\nremote a.test 1194\n<key>\n-----BEGIN PRIVATE KEY-----\nhunter2\n-----END PRIVATE KEY-----\n</key>\n<auth-user-pass>\nbob\nhunter2\n</auth-user-pass>\n", // OpenVPN
      'key "k" {\n  algorithm hmac-sha256;\n  secret\n    "hunter2";\n};\n']) { // BIND
      expect(conf(source).markdown).toContain("| Key | Value |");
      expect(conf(source).markdown).not.toContain("hunter2");
    }
    expect(toReadable(server(""), "config", { fileName: "x.ini" }).markdown).toContain("| Key | Value |");
  });

  it("masks everything the table masks", () => {
    const lines = ["password hunter2;", "\tssl_certificate_key /etc/hunter2.pem;", "requirepass = hunter2;", "apiKey: hunter2;", "db_url postgres://u:hunter2@host/db;",
      "proxy_pass http://user:p/hunter2@up;", 'set $dsn "Server=x;Password=hunter2";', "x Password=hunter2;", "hook https://hooks.slack.com/services/hunter2;",
      "auth_basic_user_file hunter2;", "\u00a0secret hunter2;", "session\\ id hunter2;", 'token "a; hunter2"; # b', "key hunter2 {", "sessionToken=hunter2;", "!token\fhunter2;", "!token\f\"x\" http://u:p@hunter2/x;"];
    for (const line of lines) {
      // Its value sits behind a closed "Show value" in the table.
      const cell = rendered(toReadable(server(line), "config", { fileName: "site.ini" }).markdown).querySelector("details");
      expect(cell?.textContent, line).toContain("hunter2");
      expect(conf(server(line)).markdown, line).not.toContain("hunter2");
      expect(code(server(line)), line).toContain("<redacted>");
    }
    expect(conf(server("password hunter2;")).markdown).toContain("Values that look secret, or stand alone on a line, are shown as &lt;redacted\\>");
  });

  it("masks a secret that the table never showed or only by chance hid", () => {
    for (const body of ['password\n  "hunter2";', "password\n  hunter2 x;", 'proxy_set_header Authorization\n  "Bearer hunter2";', 'password "one\n  two hunter2\n  three";',
      "password one\n  hunter2;", "fastcgi_param DB_PASSWORD hunter2;", "hunter2;", "= hunter2;", "[hunter2 x]", "[hunter2 x # b]", "-----BEGIN KEY-----\nhunter2\n-----END KEY-----;", "proxy_set_header X-Key\n hunter;",
      "# password hunter2", "  # old backend was hunter2", "\t#hunter2", "; hunter2 x", ";\u2028hunter2 x;", "location / { # hunter2", "key x { # hunter2", "set $x 1; # hunter2", "set $x 1;#hunter2", "set $x it's; # hunter2's", 'set $x "a # hunter2";', "rewrite ^/it's$ /x; # don't tell hunter2"]) {
      const shown = conf(server(body)).markdown;
      expect(shown, body).toContain("```nginx\n");
      expect(shown, body).not.toContain("hunter");
      expect(shown, body).toContain("server_tokens off;");
    }
    const apache = conf("<Location /x>\n  SetEnv DB_PASSWORD \\\n  hunter2 x\n  hunter2\n  # hunter2\n  Require all denied\n</Location>\n").markdown;
    expect(apache).not.toContain("hunter2");
    expect(apache).toContain("Require all denied");
  });

  it("shows no word that the table does not, whatever the lines", () => {
    let seed = 0xc0f;
    const random = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) % n; };
    const pieces = ["W", "W", "W;", " ", " ", "\n", "\n", "\n", " {\n", "}\n", ";\n", "\\\n", "#", " # W", '"', "'", '"W"', "=", ":", "password ", "X-Api-Key ", "set $x W;\n", "http://W:W@W/W", "[", "]", "<W>\n", "</W>\n", "\u00a0", "\t"];
    for (let i = 0; i < 1500; i++) {
      let words = 0;
      const text = Array.from({ length: 4 + random(20) }, () => pieces[random(pieces.length)]!.replace(/W/g, () => `w${words++}q`)).join("");
      const source = i % 2 ? server(`${"gzip on;\n".repeat(20)}${text}`) : `<VirtualHost *:80>\n${text}\n</VirtualHost>\n`;
      const shown = code(source);
      const known = table(source);
      expect(Array.from(shown.matchAll(/w\d+q/g), m => m[0]).filter(word => !known.includes(word)), JSON.stringify(source)).toEqual([]);
    }
  }, 60_000);

  it("hides the whole of a value that holds a secret, as the table does", () => {
    expect(code(server("  proxy_pass https://u:p@up.test/x?sig=abc;"))).toContain("\n  proxy_pass <redacted>;\n}");
  });

  it("stops hiding where the statement ends", () => {
    expect(code('server {\n  password "a";\n  listen 80;\n  auth_basic "x"; # note\n  root /srv;\n}')).toBe("server {\n  password <redacted>;\n  listen 80;\n  auth_basic <redacted>; # <not shown>\n  root /srv;\n}");
    expect(code("<Location /x>\n  AuthPassword x\n  Require user a\n</Location>")).toBe("<Location /x>\n  AuthPassword <redacted>\n  Require user a\n</Location>");
  });

  it("cuts at the line budget and stays linear on hostile lines", () => {
    const view = conf("http {\n" + "b 1;\n".repeat(10) + "}\n", { maxLines: 3 });
    expect(view.truncated).toBe(true);
    expect(view.markdown).toContain("Showing 3 of 12 lines.");
    const started = performance.now();
    for (const s of [" ", "#", "<a", "password ", '"', "\\", "a=", "://", "{", "x\n", "<If ", "; ", " #", "location "]) {
      conf(`http {\na 1;\n${s.repeat(200_000 / s.length)}\n}\n`);
      conf(`<Location /x>\n${s.repeat(200_000 / s.length)}x\n</Location>\n`);
    }
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);
});

describe("INI and conf lines as their programs read them", () => {
  const cells = (name: string, ...lines: string[]): string[][] => {
    const root = rendered(toReadable(lines.join("\n"), "config", { fileName: name }).markdown);
    root.querySelectorAll("br").forEach(br => { br.replaceWith("\n"); });
    root.querySelectorAll("summary").forEach(summary => { summary.textContent = "HIDDEN:"; });
    return tableRows(root).flat().map(row => [row.key, row.value]);
  };
  const headings = (name: string, ...lines: string[]): string[] =>
    [...rendered(toReadable(lines.join("\n"), "config", { fileName: name }).markdown).querySelectorAll("h2")].map(h => h.textContent ?? "");

  it("keeps the spaces of an .ini key: the first = or : ends it, and whitespace only where there is neither", () => {
    expect(cells("game.ini", "Full Screen=1", "line length : 88", "motd Welcome home", "a\\=b c = d", "url http://x.test/?a=b", "server string =")).toEqual([
      ["Full Screen", "1"], ["line length", "88"], ["motd", "Welcome home"], ["a=b c", "d"], ["url", "http://x.test/?a=b"], ["server string", "(empty)"],
    ]);
  });

  it("keeps the spaces of a .conf key before an = with a space beside it, and only there", () => {
    expect(cells("smb.conf", "[global]", "   server string = Samba %h", "   log file= /var/log/%m", "   idmap config * : backend = tdb")).toEqual([
      ["server string", "Samba %h"], ["log file", "/var/log/%m"], ["idmap config * : backend", "tdb"],
    ]);
    const plain = ["HostName x", "args --mode=prod", "url http://x.test/a=b", "Include /etc/a=b.conf", "Include /etc/a = b", 'set -g status-left "a = b"',
      "run --mode = prod", "if [ $a = b ]", "rule a == b", "x y => z", "RewriteRule ^/x$ /y?q= [L]", "base dc=example, dc=org", "SetEnv FOO=bar"];
    expect(cells("x.conf", ...plain)).toEqual(plain.map(line => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]));
  });

  it.each(["a.ini", "a.conf"])("masks a secret under a key of several words in %s, and shows nothing that was masked", name => {
    expect(cells(name, "api key = abc123", "client secret = zzz", "db passphrase = q", "session id = s1")).toEqual([
      ["api key", "HIDDEN:abc123"], ["client secret", "HIDDEN:zzz"], ["db passphrase", "HIDDEN:q"], ["session id", "HIDDEN:s1"],
    ]);
    // The text after a secret's name may be the secret, so it never moves into the key.
    expect(cells(name, "token dGhpcw==", "password hunter2 = x", "key name = x", "db postgres://u:hunter2@h/x?a = b", "hook hooks.slack.com/services/T0 a = b").map(row => row[0]))
      .toEqual(["token", "password", "key", "db", "hook"]);
    const fallback = toReadable("# api key = hunter2\n[x]\n[]\n", "config", { fileName: name }).markdown;
    expect(fallback).toContain("invalid document");
    expect(fallback).not.toContain("hunter2");
  });

  it("reads the lines indented below an .ini key as its value, as Python does", () => {
    expect(cells("tox.ini", "[testenv]", "deps =", "    pytest>=7", "    # a comment", "    -r requirements.txt", "", "    django: Django>=4.2", "# another", "    black==24.1",
      "commands = pytest", "    pytest --cov=src {posargs}", "    python -m build", "passenv: CI", "  HOME", "[mypy]", "files = src,", "  lib", "strict = true")).toEqual([
      ["deps", "pytest>=7\n-r requirements.txt\n\ndjango: Django>=4.2\nblack==24.1"],
      ["commands", "pytest\npytest --cov=src {posargs}\npython -m build"], ["passenv", "CI\nHOME"],
      ["files", "src,\nlib"], ["strict", "true"],
    ]);
    const view = toReadable("[a]\ndeps =\n  x\n  # c\n  y z\nk = v\n", "config", { fileName: "setup.ini" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("1 section \u00b7 2 entries \u00b7 1 comment");
  });

  it("leaves files that indent every key as they are", () => {
    const smb = ["[global]", "   workgroup = X", "\tserver role = y", "      dns proxy = no", "[homes]", "   comment =", "   path = /srv", "  [x]", "   path = /x"];
    expect(cells("smb.conf", ...smb)).toEqual([["workgroup", "X"], ["server role", "y"], ["dns proxy", "no"], ["comment", "(empty)"], ["path", "/srv"], ["path", "/x"]]);
    expect(headings("smb.conf", ...smb)).toEqual(["global", "homes", "x"]);
    expect(cells("git.ini", '[remote "origin"]', "\turl = https://x.test/a.git", "\t    fetch = +refs/*", "    [alias]", "\tco = checkout")).toEqual([
      ["url", "https://x.test/a.git"], ["fetch", "+refs/*"], ["co", "checkout"],
    ]);
    // Other kinds of blocks, and the nested keys of YAML, are not values.
    expect(cells("x.conf", "Host a", "    HostName b", "net:", "  port: 1", "network={", '  ssid="x"', "}", "list = [", '  "hunter2"')).toEqual([
      ["Host", "a"], ["HostName", "b"], ["net", "(empty)"], ["port", "1"], ["network", "{"], ["ssid", '"x"'], ["list", "["],
    ]);
    expect(cells("jail.conf", "logpath = /var/a", "          /var/b", "action =", "   x[a=b]")).toEqual([["logpath", "/var/a\n/var/b"], ["action", "x[a=b]"]]);
  });

  it("masks further lines of a value from the first that is a secret", () => {
    expect(cells("tox.ini", "password =", "   hunter2", "   more", "setenv =", "   A = 1", "   API_TOKEN = hunter2", "   B = 2", "u =", "  a", "  http://u:hunter2@h/x",
      "cert =", "  -----BEGIN PRIVATE KEY-----", "  hunter2", "x = 1", "  token", "  hunter2")).toEqual([
      ["password", "HIDDEN:hunter2\nmore"], ["setenv", "A = 1\nHIDDEN:API_TOKEN = hunter2\nB = 2"], ["u", "a\nHIDDEN:http://u:hunter2@h/x"],
      ["cert", "HIDDEN:-----BEGIN PRIVATE KEY-----\nhunter2"], ["x", "1\nHIDDEN:token\nhunter2"],
    ]);
  });

  it.each(["a.ini", "a.conf"])("masks a PEM private key in %s from its first line", name => {
    for (const kind of ["", "RSA ", "OPENSSH ", "ENCRYPTED "]) {
      const pem = [`-----BEGIN ${kind}PRIVATE KEY-----`, "MIIhunter2", "Qw8=", `-----END ${kind}PRIVATE KEY-----`];
      expect(cells(name, `provider_pem = ${pem.join("\n    ")}`, "x = 1")).toEqual([["provider_pem", `HIDDEN:${pem.join("\n")}`], ["x", "1"]]);
      expect(cells(name, `cert =\n  ${pem.join("\n  ")}`, "x = 1")).toEqual([["cert", `HIDDEN:${pem.join("\n")}`], ["x", "1"]]);
    }
    expect(cells("a.conf", "cert = -----BEGIN PRIVATE KEY-----\\", "MIIhunter2\\", "Qw8=\\", "-----END PRIVATE KEY-----", "x = 1"))
      .toEqual([["cert", "HIDDEN:-----BEGIN PRIVATE KEY----- MIIhunter2 Qw8= -----END PRIVATE KEY-----"], ["x", "1"]]);
    // Its BEGIN line may stand in a comment; and base64 without any header looks random.
    expect(cells(name, "cert =", "  # -----BEGIN PRIVATE KEY-----", "  MIIhunter2", "  -----END PRIVATE KEY-----")).toEqual([["cert", "HIDDEN:MIIhunter2\n-----END PRIVATE KEY-----"]]);
    expect(cells(name, "cert =", "  MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj", "  hunter2")).toEqual([["cert", "HIDDEN:MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\nhunter2"]]);
  });

  it("masks what follows a line that ends in a secret's name", () => {
    expect(cells("k3s.conf", "ExecStart=/bin/k3s agent --token \\", "    K10abc", "Exec=/bin/x \\", " --db-password \\", " hunter2 \\", " --port 80",
      "Run=x --api-key=\\", "  abc", "Go=x \\", " # the token\\", " abc", "No=x --no-auth \\", "  --port 80", "Cut=x --token ab\\", "  c")).toEqual([
      ["ExecStart", "/bin/k3s agent --token HIDDEN:K10abc"], ["Exec", "/bin/x --db-password HIDDEN:hunter2 --port 80"], ["Run", "x --api-key= HIDDEN:abc"],
      ["Go", "HIDDEN:x abc"], ["No", "x --no-auth --port 80"], ["Cut", "x --token ab HIDDEN:c"],
    ]);
    expect(cells("a.ini", "addopts =", "   -ra", "   --api-key", "   abc", "command = app --token", "  abc", "run = app 'db_password':", "  abc", "u =", "  x", "  # its password", "  abc",
      "env = \"API_TOKEN=a", "  b\"", "url = http://u:hun", "  ter2@h/x", "hook = https://hooks.slack.com/", "  services/T0", "eq = x", "  = y token=a", "sh = x --token=a \\", "  b")).toEqual([
      ["addopts", "-ra\n--api-key\nHIDDEN:abc"], ["command", "app --token\nHIDDEN:abc"], ["run", "app 'db_password':\nHIDDEN:abc"], ["u", "x\nHIDDEN:abc"],
      ["env", '"API_TOKEN=a\nHIDDEN:b"'], ["url", "http://u:hun\nHIDDEN:ter2@h/x"], ["hook", "https://hooks.slack.com/\nHIDDEN:services/T0"], ["eq", "x\nHIDDEN:= y token=a"], ["sh", "x --token=a \\\nHIDDEN:b"],
    ]);
  });

  it("leaves the ordinary lists of tox.ini and setup.cfg visible", () => {
    const lists: Array<[string, string[]]> = [
      ["deps", ["google-auth", "python-jwt", "google-auth[aiohttp]>=2.1", "http-cookies==1.*", "requests", "-r req/auth.txt", "."]],
      ["passenv", ["HOME", "PYPI_TOKEN", "AWS_SECRET_ACCESS_KEY", "CI"]],
      ["commands", ["twine upload -p {env:PYPI_TOKEN}", "pytest", "curl -H $API_TOKEN", "true"]],
      ["packages", ["app_auth", "django.contrib.auth", "tests/test_token", "app"]],
      ["primary_keys", ["id", "name"]],
    ];
    for (const [key, list] of lists) expect(cells("tox.ini", "[testenv]", `${key} =`, ...list.map(line => `    ${line}`))).toEqual([[key, list.join("\n")]]);
  });

  it("masks a list of secrets of several lines, not the names that Python's logging lists", () => {
    expect(cells("a.ini", "api_keys =", "  a", "  b", "tokens =", "  a", "admin_secrets =", "  a", "allowed_tokens = a,", "  b", "client passwords =", "  a", "keys =", "  a")).toEqual([
      ["api_keys", "HIDDEN:a\nb"], ["tokens", "HIDDEN:a"], ["admin_secrets", "HIDDEN:a"], ["allowed_tokens", "HIDDEN:a,\nb"], ["client passwords", "HIDDEN:a"], ["keys", "HIDDEN:a"],
    ]);
    expect(cells("a.conf", "api_keys = a, \\", "  b", "max_tokens = 4096")).toEqual([["api_keys", "HIDDEN:a, b"], ["max_tokens", "4096"]]);
    expect(cells("log.ini", "[loggers]", "keys = root", "[handlers]", "keys = a,b", "[formatters]", "keys =", "  a,", "  b")).toEqual([["keys", "root"], ["keys", "a,b"], ["keys", "a,\nb"]]);
  });

  it("does not show the text of a file whose only pair became a heading", () => {
    for (const [name, first] of [["a.ini", "[vault] ; keys"], ["a.conf", "[vault]  # keys"]] as const) {
      const view = toReadable(`${first}\nhunter2\n`, "config", { fileName: name });
      expect(view.markdown).toContain("1 section \u00b7 0 entries \u00b7 1 comment \u00b7 1 not valid");
      expect(view.markdown).toContain("- Line 2, column 1: ");
      expect(view.markdown).not.toContain("hunter2");
    }
    // Nor of a word that a final `\\` would make a key.
    expect(toReadable("x = 1\nhunter2\\\nabc\n", "config", { fileName: "a.conf" }).markdown).not.toMatch(/hunter2|abc/);
  });

  it("keeps the first word as the key of an inventory line, a time and a path", () => {
    expect(cells("hosts.ini", "[all]", "node1 ansible_host=95.54.0.12 ip=10.3.0.1 etcd_member_name=etcd1", "node2 ansible_host=10.0.0.2", "node3 ip=1 ansible_ssh_pass=hunter2",
      "node4 ansible_ssh_private_key_file=~/.ssh/x", "time 12:30", "path C:\\foo", "Full Screen=1", "line length: 88")).toEqual([
      ["node1", "ansible_host=95.54.0.12 ip=10.3.0.1 etcd_member_name=etcd1"], ["node2", "ansible_host=10.0.0.2"], ["node3", "HIDDEN:ip=1 ansible_ssh_pass=hunter2"],
      ["node4", "ansible_ssh_private_key_file=~/.ssh/x"], ["time", "12:30"], ["path", "C:\\foo"], ["Full Screen", "1"], ["line length", "88"],
    ]);
  });

  it("does not take a key that is indented deeper into the value above it", () => {
    expect(cells("a.ini", "url = http://h/?a=1", "  name = Z", "sieve = file:~/sieve;active=~/.s", "    sieve_dir = ~/s", "a = 1,", "   b = 2", "l = x", "   y", "   m = Z")).toEqual([
      ["url", "http://h/?a=1"], ["name", "Z"], ["sieve", "file:~/sieve;active=~/.s"], ["sieve_dir", "~/s"], ["a", "1,"], ["b", "2"], ["l", "x\ny"], ["m", "Z"],
    ]);
    expect(cells("www.conf", "user = www-data", "   env[PATH] = /usr/bin", "   php_admin_value[memory_limit] = 32M")).toEqual([
      ["user", "www-data"], ["env[PATH]", "/usr/bin"], ["php_admin_value[memory_limit]", "32M"],
    ]);
    // A list of pairs goes on: one more pair of its kind, unlike a key of the file.
    expect(cells("tox.ini", "setenv = A = 1", "    B = 2", "set2 = A=1", "    B=2", 'environment=A="1",', '    B="2"', "deps = x", "    y", "    Z=3")).toEqual([
      ["setenv", "A = 1\nB = 2"], ["set2", "A=1\nB=2"], ["environment", 'A="1",\nB="2"'], ["deps", "x\ny\nZ=3"],
    ]);
  });

  it("does not join the next key to a Windows folder", () => {
    expect(cells("a.conf", "path = data\\", "port = 1", "logs = ..\\logs\\", "b=2", "app = %APPDATA%\\foo\\", "# note", "c = 3", "root www\\", "Listen 80")).toEqual([
      ["path", "data\\"], ["port", "1"], ["logs", "..\\logs\\"], ["b", "2"], ["app", "%APPDATA%\\foo\\"], ["c", "3"], ["root", "www\\"], ["Listen", "80"],
    ]);
    expect(cells("a.conf", "Environment=A=1\\", "  B=2", "ExecStart=/bin/x\\", "  --y=2")).toEqual([["Environment", "A=1 B=2"], ["ExecStart", "/bin/x --y=2"]]);
  });

  it("cuts values of very many lines at the line budget", () => {
    const text = `[a]\nk = 1\ndeps =\n${"  x\n".repeat(20_005)}more = y\n  z\n`;
    const view = toReadable(text, "config", { fileName: "a.ini" });
    expect(view.truncated).toBe(true);
    expect(view.markdown.slice(-200)).toContain("Showing 20,001 of 20,007 lines of values with several lines.");
    expect(view.markdown.includes(`| deps | x${"<br>x".repeat(19_999)} |\n| more | y |\n`)).toBe(true); // each value keeps one line
    const all = toReadable(text, "config", { fileName: "a.ini", maxLines: 20_007 });
    expect(all.truncated).toBe(false);
    expect(all.markdown.includes("Showing")).toBe(false);
    const cut = toReadable("k =\n  a\n  token\n  hunter2\n", "config", { fileName: "a.ini", maxLines: 2 }).markdown;
    expect(cut).toContain("| k | a<br><details><summary>Show value</summary>token</details> |");
  });

  it("joins the lines of a .conf value that end in a backslash, as systemd does", () => {
    expect(cells("override.conf", "[Service]", "ExecStart=/bin/x --a \\", "    --b=1 \\", "# --old \\", "--c", "Restart=no", "Exec=\\", " /bin/y", "Name \\", "  a", "User=x \\", "", "Group=y \\", "[Install]", "Alias=z")).toEqual([
      ["ExecStart", "/bin/x --a --b=1 --c"], ["Restart", "no"], ["Exec", "/bin/y"], ["Name", "a"], ["User", "x"], ["Group", "y"], ["Alias", "z"],
    ]);
    expect(cells("a.conf", "root = C:\\www\\", "port = 1", "a = b\\\\", "c = d")).toEqual([["root", "C:\\www\\"], ["port", "1"], ["a", "b\\\\"], ["c", "d"]]);
    expect(cells("a.conf", "run = x \\", "  password=hunter2", "password \\", "  hunter2", "sort \\", "  password hunter2", "u = http://u:hun\\", "  ter2@h/x")).toEqual([
      ["run", "x HIDDEN:password=hunter2"], ["password", "HIDDEN:hunter2"], ["sort", "HIDDEN:password hunter2"], ["u", "HIDDEN:http://u:hun ter2@h/x"],
    ]);
    // Only a .conf file: elsewhere it may be a Windows folder.
    expect(cells("a.ini", "dir = data\\", "port = 1")).toEqual([["dir", "data\\"], ["port", "1"]]);
  });

  it("masks lone words that could be secrets: a password option, a comment or heading that says so, the shape of a token", () => {
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(cells("a.conf", "[Service]", "ExecStart=/usr/bin/mysqldump -u root \\", "  --all-databases \\", "  -phunter2zz", "Exec=redis-cli -a \\", "  hunter2zz")).toEqual([
      ["ExecStart", "/usr/bin/mysqldump -u root --all-databases HIDDEN:-phunter2zz"], ["Exec", "redis-cli -a HIDDEN:hunter2zz"],
    ]);
    for (const lines of [["stripe =", "  # secret key (rotated in May)", "  hunter2zz"], ["recovery_codes =", "  8f3k", "  22mx"], ["[tokens]", "github =", "  abc"],
      ["id =", `  ${uuid}`], ["x =", "  MADEUPTOKEN12"], ["x =", "  made-Up_token-ABC-0123"], ["command =", "  app --authkey", "  abc"], ["deps =", "  api_token_v1==12345678"]]) {
      expect(JSON.stringify(cells("a.ini", ...lines)), lines.join("|")).toContain("HIDDEN");
    }
    for (const lines of [["passenv =", "  API_TOKEN", "  HOME"], ["deps =", "  pytest", "  python3-dev", "  -e.", "  base64io==1.0.3", "  tests/unit_2024"], ["ports =", "  -p8080", "  8080"], ["cmd =", "  x", "  # run the tests", "  y"]]) {
      expect(JSON.stringify(cells("a.ini", ...lines)), lines.join("|")).not.toContain("HIDDEN");
    }
  });

  it("reads a section heading with a comment after it", () => {
    const lines = ["[a]", "x = 1", "[b] ; second", "y = 2", "[mysqld]   # server [main]", "z = 3", "[c];d", '[branch "x] ; y"]', "[e[1]] # f"];
    expect(headings("my.ini", ...lines.flatMap(line => line.includes("=") ? [line] : [line, "k = v"]))).toEqual(["a", "b", "mysqld", "c", 'branch "x] ; y"', "e[1]"]);
    expect(toReadable(lines.join("\n"), "config", { fileName: "my.ini" }).markdown).toContain("6 sections \u00b7 3 entries \u00b7 4 comments");
    expect(cells("a.ini", "[a] = 1", "[a] = 1 ; b", "[a] = [1]", "[a] #b", "[c]#d = 2")).toEqual([["[a]", "1"], ["[a]", "1 ; b"], ["[a]", "[1]"], ["[c]#d", "2"]]);
  });

  it("stays linear on hostile keys, continuations and headings", () => {
    const n = 1024 * 1024;
    const started = performance.now();
    for (const [name, text] of [["a.ini", `${"a ".repeat(n / 2)}= 1`], ["a.conf", `${"a -".repeat(n / 3)} = 1`], ["a.ini", `a =\n${"  b c\n".repeat(n / 6)}`],
      ["a.ini", `a =\n  b\n${"\n".repeat(n)}  c`], ["a.conf", `a = b \\\n${"x \\\n".repeat(n / 4)}`], ["a.conf", "a\\\n".repeat(n / 3)], ["a.ini", `[${"] ".repeat(n / 2)}`], ["a.ini", `[${"]=".repeat(n / 2)} ;`],
      ["a.ini", `a = ${"b".repeat(n / 2)} = 1\n${"  c = d\n".repeat(n / 16)}`], ["a.ini", `a =\n  PRIVATE KEY${"END ".repeat(n / 4)}`], ["a.ini", `${"a".repeat(n / 2)} = 1\n${"  b=\n".repeat(n / 10)}`],
      ["a.conf", "path = data\\\nport = 1\n".repeat(n / 23)], ["a.conf", `a = b\\\n${"# c\n".repeat(n / 4)}`]] as const) {
      toReadable(text, "config", { fileName: name });
    }
    expect(performance.now() - started).toBeLessThan(20_000); // about 4 s; quadratic work takes minutes
  }, 60_000);
});
