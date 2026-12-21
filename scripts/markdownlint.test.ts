import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const cli = createRequire(import.meta.url).resolve("markdownlint-cli2");
const cliBin = fileURLToPath(new URL("./markdownlint-cli2-bin.mjs", pathToFileURL(cli)));

function lint(t: TestContext, markdown: string) {
  const directory = mkdtempSync(join(tmpdir(), "pi-markdownlint-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "fixture.md"), markdown);
  writeFileSync(
    join(directory, ".markdownlint-cli2.yaml"),
    readFileSync(new URL("../.markdownlint-cli2.yaml", import.meta.url)),
  );
  const result = spawnSync(process.execPath, [cliBin], {
    cwd: directory,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

test("Markdown lint accepts inline and block math with the repository configuration", (t) => {
  const result = lint(t, "# Math\n\nInline $x^2$.\n\n$$\n\\sum_{i=1}^{n}i\n$$\n");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Linting: 1 file\b/u);
});

test("Markdown lint still reports violations in documents containing math", (t) => {
  const result = lint(t, "Inline $x^2$ without a heading.\n");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /MD041/u);
});
