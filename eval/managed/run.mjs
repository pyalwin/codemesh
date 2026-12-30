#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  cpSync,
  lstatSync,
  realpathSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { basename, resolve, join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Loop } from "./loop.mjs";
import { shell } from "./sandbox.mjs";

function directory(dir) {
  const root = realpathSync(dir);
  if (!lstatSync(root).isDirectory()) throw Error("Expected directory");
  return root;
}
function clone(src, dest) {
  if (!relative(src, dest).startsWith("..")) throw Error("Keep run outputs outside the source tree");
  cpSync(src, dest, {
    recursive: true,
    filter: (p) => {
      if (
        [".git", ".codemesh", "__pycache__", ".pytest_cache", ".venv", "node_modules"].includes(basename(p))
      )
        return false;
      const stat = lstatSync(p);
      if (!stat.isDirectory() && !stat.isFile())
        throw Error("Only plain files and directories allowed: " + p);
      return true;
    },
  });
}
export async function runOne(task, dir, opt, decide) {
  mkdirSync(dir, { mode: 0o700 });
  const root = join(dir, "project");
  clone(directory(task.source), root);
  const start = Date.now();
  const loop = new Loop(root, dir, task.prompt, opt);
  const initialized = Date.now();
  const metrics = await loop.run(decide);
  metrics.setupMs = initialized - start;
  metrics.elapsedMs = Date.now() - start;
  if (task.grade) {
    // Grader and hidden files only become visible after the last model call.
    const grading = join(dir, "grading");
    clone(root, grading);
    if (task.hidden) cpSync(task.hidden, grading, { recursive: true, force: true });
    const result = shell(grading, task.grade, { timeout: opt.commandTimeout, venv: opt.venv });
    metrics.gradeExit = result.code;
    metrics.passed = result.code === 0;
    writeFileSync(join(dir, "grade.log"), result.raw);
  }
  writeFileSync(join(dir, "metrics.json"), JSON.stringify(metrics, null, 2));
  return metrics;
}
export function options(args) {
  const defaults = {
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    arms: "ABCDE",
    repeats: 1,
    turns: 12,
    wall: 1200000,
    timeout: 120000,
    commandTimeout: 60000,
    keep: 2,
    interval: 6,
    l1: 4096,
    l2: 4096,
    l3: 24576,
  };
  const flags = Object.fromEntries(
    [...Object.keys(defaults), "task", "out", "venv"].map((k) => [k, { type: "string" }]),
  );
  const { values } = parseArgs({ args, options: flags });
  const opt = { ...defaults, ...values };
  for (const [key, val] of Object.entries(defaults))
    if (typeof val === "number") {
      opt[key] = Number(opt[key]);
      if (!Number.isSafeInteger(opt[key]) || opt[key] < 1) throw Error("Invalid " + key);
    }
  if (
    !opt.task ||
    !opt.out ||
    !/^[ABCDE]+$/.test(opt.arms) ||
    new Set(opt.arms).size !== opt.arms.length ||
    !["openai", "codex"].includes(opt.provider) ||
    opt.keep > 2
  )
    throw Error("Set --task FILE --out NEW_DIR [--arms ABCDE] [--keep 1|2]");
  if (opt.provider === "openai" && !values.model) throw Error("Supply the exact API model ID with --model");
  if (opt.venv) opt.venv = directory(opt.venv);
  return opt;
}
async function main() {
  const opt = options(process.argv.slice(2));
  process.umask(0o077);
  const tasks = JSON.parse(readFileSync(opt.task, "utf8"));
  const root = resolve(opt.out);
  mkdirSync(root);
  writeFileSync(join(root, "settings.json"), JSON.stringify(opt, null, 2));
  const rows = [];
  for (const [idx, task] of tasks.entries()) {
    if (!/^[a-z0-9_-]+$/i.test(task.name) || !task.prompt) throw Error("Invalid task");
    for (const k of ["source", "hidden"]) if (task[k]) task[k] = resolve(dirname(opt.task), task[k]);
    for (let rep = 0; rep < opt.repeats; rep++) {
      const offset = (idx + rep) % opt.arms.length;
      for (const arm of opt.arms.slice(offset) + opt.arms.slice(0, offset)) {
        const dir = join(root, task.name + "-" + rep + "-" + arm);
        const row = { task: task.name, repeat: rep, arm };
        try {
          Object.assign(row, await runOne(task, dir, { ...opt, arm }));
        } catch (e) {
          row.error = e.message;
          process.exitCode = 1;
        }
        rows.push(row);
        writeFileSync(join(root, "results.json"), JSON.stringify(rows, null, 2));
        console.log(JSON.stringify(row));
        if (row.error) return;
      }
    }
  }
}
if (fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
