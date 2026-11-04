/**
 * The files matching `pattern` that are on disk right now, committed or not.
 *
 * `--others --exclude-standard` as well as `--cached`: a gate that checks only
 * committed files cannot fail on a new file until after it has landed, which is
 * exactly when it stops being cheap to fix. `--cached` still lists a file
 * deleted from disk but not from the index, so those are dropped; a gate that
 * read one would fail on a file that is gone.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export function workingTreeFiles(repoRoot, pattern) {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", pattern],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\n")
    .filter((file) => file !== "" && existsSync(path.join(repoRoot, file)));
}
