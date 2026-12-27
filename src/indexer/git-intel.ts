/**
 * Git intelligence extractor — churn hotspots & pairwise co-change coupling.
 * Uses `execFileSync` with argv (no shell interpolation). Non-fatal if not a git repo.
 */

import { execFileSync } from "node:child_process";

export interface GitIntelResult {
  gitHead: string | null;
  churn: Map<string, { changeCount: number; lastChanged: string }>;
  coChanges: Array<{ fromPath: string; toPath: string; count: number; confidence: number }>;
}

export function getGitHead(projectRoot: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    return null;
  }
}

export function analyzeGitHistory(projectRoot: string, maxCommits = 200): GitIntelResult {
  const gitHead = getGitHead(projectRoot);
  const churn = new Map<string, { changeCount: number; lastChanged: string }>();
  const coChanges: Array<{ fromPath: string; toPath: string; count: number; confidence: number }> = [];

  let logOut: string;
  try {
    logOut = execFileSync(
      "git",
      ["log", `-n${maxCommits}`, "--name-only", "--pretty=format:__COMMIT__%aI"],
      {
        cwd: projectRoot,
        encoding: "utf-8",
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  } catch {
    return { gitHead, churn, coChanges };
  }

  const pairCounts = new Map<string, number>();
  let currentDate = "";
  let currentFiles: string[] = [];

  const flushCommit = (): void => {
    if (currentFiles.length === 0) return;
    const unique = [...new Set(currentFiles)];
    for (const f of unique) {
      const prev = churn.get(f);
      if (!prev) churn.set(f, { changeCount: 1, lastChanged: currentDate });
      else prev.changeCount += 1;
    }
    // Skip giant bulk commits (>20 files) to avoid noisy co-change edges
    if (unique.length >= 2 && unique.length <= 20) {
      unique.sort();
      for (let i = 0; i < unique.length; i++) {
        for (let j = i + 1; j < unique.length; j++) {
          const key = `${unique[i]}\0${unique[j]}`;
          pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
        }
      }
    }
    currentFiles = [];
  };

  for (const line of logOut.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("__COMMIT__")) {
      flushCommit();
      currentDate = trimmed.slice("__COMMIT__".length);
    } else {
      currentFiles.push(trimmed);
    }
  }
  flushCommit();

  for (const [key, count] of pairCounts) {
    if (count < 3) continue;
    const [a, b] = key.split("\0");
    const ca = churn.get(a)?.changeCount ?? count;
    const cb = churn.get(b)?.changeCount ?? count;
    const confidence = count / Math.min(ca, cb);
    if (confidence >= 0.3) {
      coChanges.push({
        fromPath: a,
        toPath: b,
        count,
        confidence: Math.round(confidence * 100) / 100,
      });
    }
  }

  return { gitHead, churn, coChanges };
}
