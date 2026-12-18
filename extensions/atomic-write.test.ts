import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeFileAtomicSync } from "./atomic-write.ts";

function runFault(mode: "eexist" | "partial-write" | "rename", path: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const moduleUrl = new URL("./atomic-write.ts", import.meta.url).href;
  const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [mode, path, moduleUrl] = process.argv.slice(-3);
const realOpen = fs.openSync;
const realWrite = fs.writeFileSync;
let foreign = null;
if (mode === "eexist") {
  fs.openSync = (target, flags, fileMode) => {
    if (flags === "wx") {
      realWrite(target, "foreign", { mode: 0o600 });
      foreign = target;
      const error = new Error("EEXIST: file already exists");
      error.code = "EEXIST";
      throw error;
    }
    return realOpen(target, flags, fileMode);
  };
} else if (mode === "partial-write") {
  fs.writeFileSync = (target, data, options) => {
    if (typeof target === "number") {
      realWrite(target, String(data).slice(0, 2));
      const error = new Error("EIO: partial write");
      error.code = "EIO";
      throw error;
    }
    return realWrite(target, data, options);
  };
} else if (mode === "rename") {
  fs.renameSync = () => {
    const error = new Error("EIO: rename failed");
    error.code = "EIO";
    throw error;
  };
}
syncBuiltinESMExports();
const { writeFileAtomicSync } = await import(moduleUrl);
try {
  writeFileAtomicSync(path, "updated");
  console.log(JSON.stringify({ error: "", foreign }));
} catch (error) {
  console.log(JSON.stringify({ error: error.code ?? "", foreign }));
}
`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script, mode, path, moduleUrl],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("writeFileAtomicSync creates parent directories and replaces content cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-atomic-write-"));
  try {
    const target = join(root, "nested", "state.json");
    writeFileAtomicSync(target, '{"v":1}\n');
    assert.equal(readFileSync(target, "utf8"), '{"v":1}\n');
    writeFileAtomicSync(target, '{"v":2}\n');
    assert.equal(readFileSync(target, "utf8"), '{"v":2}\n');
    assert.deepEqual(readdirSync(join(root, "nested")), ["state.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeFileAtomicSync never deletes a foreign temp file on EEXIST and cleans up its own temp file on failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-atomic-write-faults-"));
  const target = join(root, "state.json");
  try {
    writeFileSync(target, "original");
    const eexist = await runFault("eexist", target);
    assert.equal(eexist.code, 0, eexist.stderr);
    const eexistOut = JSON.parse(eexist.stdout.trim()) as { error: string; foreign: string | null };
    assert.equal(eexistOut.error, "EEXIST");
    assert.ok(eexistOut.foreign);
    assert.equal(readFileSync(eexistOut.foreign!, "utf8"), "foreign");
    assert.equal(readFileSync(target, "utf8"), "original");
    rmSync(eexistOut.foreign!, { force: true });

    for (const mode of ["partial-write", "rename"] as const) {
      const result = await runFault(mode, target);
      assert.equal(result.code, 0, result.stderr);
      const out = JSON.parse(result.stdout.trim()) as { error: string };
      assert.equal(out.error, "EIO", mode);
      assert.equal(readFileSync(target, "utf8"), "original", mode);
      assert.deepEqual(readdirSync(root), ["state.json"], mode);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
