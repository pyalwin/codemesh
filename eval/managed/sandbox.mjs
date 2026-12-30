import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

// Disposable Linux mount namespace. Shell writes are discarded. The trusted
// runner handles persistent edits via exact, guarded, in-tree replacements.
export function shell(root, command, { timeout = 30000, venv } = {}) {
  const flags = ["--die-with-parent", "--new-session", "--unshare-all", "--clearenv"];
  for (const p of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/alternatives", "/etc/ld.so.cache"])
    if (existsSync(p)) flags.push("--ro-bind", p, p);
  flags.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
    "--ro-bind",
    root,
    "/src",
    "--tmpfs",
    "/work",
    "--chdir",
    "/work",
    "--setenv",
    "HOME",
    "/tmp/home",
    "--setenv",
    "LC_ALL",
    "C.UTF-8",
    "--setenv",
    "TERM",
    "xterm",
  );
  const rg = spawnSync("which", ["rg"], { encoding: "utf8" }).stdout.trim();
  if (rg) flags.push("--ro-bind", realpathSync(rg), "/tools/rg");
  if (venv) {
    const bin = realpathSync(join(venv, "bin/python"));
    const prefix = join(bin, "../..");
    if (!prefix.startsWith("/usr/") && prefix != "/usr") {
      if (!existsSync(join(prefix, "lib")) || prefix === "/" || prefix === "/opt")
        throw Error("Invalid Python prefix");
      flags.push("--ro-bind", prefix, prefix);
    }
    flags.push("--ro-bind", venv, "/.venv");
  }
  flags.push(
    "--setenv",
    "PATH",
    "/tools:/.venv/bin:/usr/local/bin:/usr/bin:/bin",
    "--",
    "/bin/bash",
    "-c",
    'set -e; cp -a /src/. .; exec /bin/bash -o pipefail -c "$1"',
    "harness",
    command,
  );
  const p = spawnSync("bwrap", flags, {
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 ** 2,
    env: { PATH: "/usr/bin:/bin" },
  });
  if (p.error) throw p.error;
  if (p.stderr.startsWith("bwrap:")) throw Error(p.stderr.slice(0, 300));
  return { code: p.status ?? 128, raw: p.stdout + (p.stderr ? "\n[stderr]\n" + p.stderr : "") };
}
