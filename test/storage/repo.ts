import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const findGit = async () => "git";

export function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `shipwreck-${prefix}-`)));
}

export function git(cwd: string, ...args: string[]): string {
  return cp.execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A committed repository with the given files (contents as bytes or text). */
export function makeRepo(files: Record<string, string | Buffer>, config: Record<string, string> = {}): string {
  const dir = tempDir("repo");
  git(dir, "init", "--quiet");
  for (const [k, v] of Object.entries({
    "user.email": "t@example.com",
    "user.name": "t",
    "commit.gpgsign": "false",
    "core.autocrlf": "false",
    ...config,
  })) {
    git(dir, "config", k, v);
  }
  for (const [rel, body] of Object.entries(files)) write(dir, rel, body);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "init");
  return dir;
}

export function write(dir: string, rel: string, body: string | Buffer): string {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
}

export function read(dir: string, rel: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, rel), "utf8");
  } catch {
    return undefined;
  }
}
