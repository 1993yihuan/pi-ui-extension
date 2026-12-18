import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkHygiene } from "./check-hygiene.mjs";

function createRepoFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-check-hygiene-"));
  mkdirSync(join(root, "extensions", "sidebar"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "extensions", "atomic-write.ts"), 'export const ok = () => openSync("x", "wx");\n');
  writeFileSync(join(root, "extensions", "sidebar", "panel.ts"), "export function findLayoutBox() {}\n");
  writeFileSync(join(root, "extensions", "i18n.ts"), "export function errorMessage(e: unknown) { return String(e); }\n");
  writeFileSync(join(root, "scripts", "ok.mjs"), "export const x = 1;\n");
  return root;
}

test("checkHygiene passes on the real repository", () => {
  const result = checkHygiene();
  assert.ok(result.extensionFiles > 0);
  assert.ok(result.scriptFiles > 0);
});

test("checkHygiene rejects empty dirs, duplicated helpers and oversized files", () => {
  const root = createRepoFixture();
  try {
    assert.doesNotThrow(() => checkHygiene(root, { maxLines: 10 }));

    mkdirSync(join(root, "extensions", "leftover"));
    assert.throws(() => checkHygiene(root), /Empty leftover directory under extensions\/: extensions\/leftover/);
    rmSync(join(root, "extensions", "leftover"), { recursive: true });

    writeFileSync(join(root, "extensions", "dup-wx.ts"), 'writeFileSync(p, s, { flag: "wx" });\n');
    assert.throws(() => checkHygiene(root), /extensions\/dup-wx\.ts duplicates sync "wx" atomic write logic/);
    rmSync(join(root, "extensions", "dup-wx.ts"));

    writeFileSync(join(root, "extensions", "dup-box.ts"), "function findLayoutBox() { return undefined; }\n");
    assert.throws(() => checkHygiene(root), /extensions\/dup-box\.ts duplicates findLayoutBox\(\)/);
    rmSync(join(root, "extensions", "dup-box.ts"));

    writeFileSync(join(root, "extensions", "dup-err.ts"), "function errorMessage(e: unknown) { return String(e); }\n");
    assert.throws(() => checkHygiene(root), /extensions\/dup-err\.ts duplicates errorMessage\(\)/);
    rmSync(join(root, "extensions", "dup-err.ts"));

    writeFileSync(join(root, "extensions", "huge.ts"), "export const line = 1;\n".repeat(12));
    assert.throws(() => checkHygiene(root, { maxLines: 10 }), /extensions\/huge\.ts has 12 lines \(limit 10\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
