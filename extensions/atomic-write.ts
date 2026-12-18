import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Atomic, user-private file persistence.
 * Ownership starts when "wx" opens the temporary file, so a partial write or
 * failed rename cleans up only its own file while EEXIST never touches a foreign one.
 */
export function writeFileAtomicSync(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  let opened = true;
  try {
    writeFileSync(fd, text, { encoding: "utf8" });
    closeSync(fd);
    opened = false;
    renameSync(temporary, path);
  } finally {
    if (opened) { try { closeSync(fd); } catch { /* keep the original failure */ } }
    rmSync(temporary, { force: true });
  }
}
