#!/usr/bin/env python3
"""
Controlled 6-Arm Live Context Ablation Benchmark for CodeMesh v2.5.0.

Measures real cumulative input tokens, cached vs. uncached input tokens, CLI-reported USD,
peak turn input, output tokens, model calls, wall-clock time, prefix-cache stability,
and independent hidden acceptance scores across two real open-source repos (gin, hono).

Arms:
  A  native_full        Append-only `--resume` session with filesystem tools + raw tests (48 KB cap)
  B  codemesh_full      Append-only `--resume` session with CodeMesh nav tools + raw tests (48 KB cap)
  C  codemesh_obs_full  Append-only `--resume` session with CodeMesh nav + `obs record/get` compression
  D  codemesh_bounded   Stateless 3-layer bounded harness driven by real `dist/cli.js context` + `obs`
  E  fs_bounded         Stateless 3-layer bounded harness with plain filesystem tools + `obs` (control)
  F  codemesh_epoch     Append-only within adaptive epochs, with managed checkpoints
"""

from __future__ import annotations

import argparse
from collections import OrderedDict
from contextlib import nullcontext
from dataclasses import asdict, dataclass
import fcntl
import math
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
CODEMESH_CLI = REPO_ROOT / "dist" / "cli.js"
BENCH_BASE = Path("/tmp/codemesh-oss-bench")

DEFAULT_L1_BUDGET = 6144
DEFAULT_L2_BUDGET = 4096
DEFAULT_L3_BUDGET = 16384
DEFAULT_CHECKPOINT_INTERVAL = 6
RAW_TEST_CAP_BYTES = 48 * 1024
LAST_RESULT_CLIP_BYTES = 3 * 1024

IGNORE_DIRS = {".git", ".codemesh", "node_modules", "dist", "build", "__pycache__", ".venv", ".pytest_cache"}

ARM_NAMES = {
    "A": "native_full",
    "B": "codemesh_full",
    "C": "codemesh_obs_full",
    "D": "codemesh_bounded",
    "E": "fs_bounded",
    "F": "codemesh_epoch",
    "G": "codemesh_v26_auto",
}

# ─── Hidden Acceptance Suites ───────────────────────────────────────

GIN_HIDDEN_TEST = r'''package gin

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func newHiddenTestCtx() (*Context, *httptest.ResponseRecorder) {
	SetMode(TestMode)
	w := httptest.NewRecorder()
	c, _ := CreateTestContext(w)
	req, _ := http.NewRequest(http.MethodGet, "/", nil)
	c.Request = req
	return c, w
}

func TestV25Hidden_GetStringOrDefault_Present(t *testing.T) {
	c, _ := newHiddenTestCtx()
	c.Set("k", "hello")
	if got := c.GetStringOrDefault("k", "fallback"); got != "hello" {
		t.Fatalf("got %q want %q", got, "hello")
	}
}

func TestV25Hidden_GetStringOrDefault_EmptyString(t *testing.T) {
	c, _ := newHiddenTestCtx()
	c.Set("k", "")
	if got := c.GetStringOrDefault("k", "fallback"); got != "" {
		t.Fatalf("empty string should be preserved; got %q", got)
	}
}

func TestV25Hidden_GetStringOrDefault_MissingAndNonString(t *testing.T) {
	c, _ := newHiddenTestCtx()
	if got := c.GetStringOrDefault("missing", "def"); got != "def" {
		t.Fatalf("missing key got %q want %q", got, "def")
	}
	c.Set("num", 42)
	if got := c.GetStringOrDefault("num", "def"); got != "def" {
		t.Fatalf("non-string key got %q want %q", got, "def")
	}
}

func TestV25Hidden_MustGetString_Valid(t *testing.T) {
	c, _ := newHiddenTestCtx()
	c.Set("user", "alice")
	if got := c.MustGetString("user"); got != "alice" {
		t.Fatalf("got %q want %q", got, "alice")
	}
	c.Set("empty", "")
	if got := c.MustGetString("empty"); got != "" {
		t.Fatalf("empty string should be allowed; got %q", got)
	}
}

func TestV25Hidden_MustGetString_MissingPanics(t *testing.T) {
	c, _ := newHiddenTestCtx()
	defer func() {
		r := recover()
		if r == nil {
			t.Fatal("expected panic for missing key")
		}
		if !strings.Contains(toStringPanic(r), "missing_key") {
			t.Fatalf("panic %v does not mention key name", r)
		}
	}()
	_ = c.MustGetString("missing_key")
}

func TestV25Hidden_MustGetString_NonStringPanics(t *testing.T) {
	c, _ := newHiddenTestCtx()
	c.Set("bad_key", 1234)
	defer func() {
		r := recover()
		if r == nil {
			t.Fatal("expected panic for non-string key")
		}
		if !strings.Contains(toStringPanic(r), "bad_key") {
			t.Fatalf("panic %v does not mention key name", r)
		}
	}()
	_ = c.MustGetString("bad_key")
}

func toStringPanic(r any) string {
	switch v := r.(type) {
	case string:
		return v
	case error:
		return v.Error()
	default:
		return ""
	}
}

func TestV25Hidden_ByTypeFirst_MatchAndNil(t *testing.T) {
	var errs errorMsgs
	if errs.ByTypeFirst(ErrorTypePublic) != nil {
		t.Fatal("expected nil on empty slice")
	}
	e1 := &Error{Err: errors.New("priv"), Type: ErrorTypePrivate}
	e2 := &Error{Err: errors.New("pub1"), Type: ErrorTypePublic}
	e3 := &Error{Err: errors.New("pub2"), Type: ErrorTypePublic}
	errs = append(errs, e1, e2, e3)
	if got := errs.ByTypeFirst(ErrorTypePublic); got != e2 {
		t.Fatalf("got %v want first public error %v", got, e2)
	}
	if got := errs.ByTypeFirst(ErrorTypeAny); got != e1 {
		t.Fatalf("got %v want first error for ErrorTypeAny %v", got, e1)
	}
	if got := errs.ByTypeFirst(ErrorTypeBind); got != nil {
		t.Fatalf("expected nil for unmatched type, got %v", got)
	}
}

func TestV25Hidden_HasErrorType(t *testing.T) {
	c, _ := newHiddenTestCtx()
	if c.HasErrorType(ErrorTypePublic) {
		t.Fatal("expected false with no errors")
	}
	_ = c.Error(errors.New("boom")).SetType(ErrorTypeBind)
	if !c.HasErrorType(ErrorTypeBind) {
		t.Fatal("expected true for ErrorTypeBind")
	}
	if !c.HasErrorType(ErrorTypeAny) {
		t.Fatal("expected true for ErrorTypeAny")
	}
	if c.HasErrorType(ErrorTypePublic) {
		t.Fatal("expected false for ErrorTypePublic")
	}
}

func TestV25Hidden_AbortWithErrorMeta_Basic(t *testing.T) {
	c, w := newHiddenTestCtx()
	baseErr := errors.New("unauthorized")
	meta := map[string]string{"reason": "expired"}
	ret := c.AbortWithErrorMeta(http.StatusUnauthorized, baseErr, meta)
	if !c.IsAborted() {
		t.Fatal("expected context to be aborted")
	}
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status got %d want %d", w.Code, http.StatusUnauthorized)
	}
	if ret == nil || ret.Err != baseErr {
		t.Fatalf("returned error mismatch: %v", ret)
	}
	if ret.Type != ErrorTypePrivate {
		t.Fatalf("type got %v want ErrorTypePrivate", ret.Type)
	}
	m, ok := ret.Meta.(map[string]string)
	if !ok || m["reason"] != "expired" {
		t.Fatalf("meta mismatch: %#v", ret.Meta)
	}
	if len(c.Errors) != 1 || c.Errors[0] != ret {
		t.Fatalf("expected error recorded in c.Errors, got %v", c.Errors)
	}
}

func TestV25Hidden_AbortWithErrorMeta_NilMeta(t *testing.T) {
	c, w := newHiddenTestCtx()
	ret := c.AbortWithErrorMeta(http.StatusTeapot, errors.New("teapot"), nil)
	if !c.IsAborted() || w.Code != http.StatusTeapot {
		t.Fatalf("unexpected abort/status: aborted=%v code=%d", c.IsAborted(), w.Code)
	}
	if ret == nil || ret.Type != ErrorTypePrivate || ret.Meta != nil {
		t.Fatalf("unexpected error record: %#v", ret)
	}
}
'''

HONO_HIDDEN_TEST = r'''import { Hono } from './hono'

describe('v2.5 hidden acceptance suite', () => {
  it('jsonl serializes array items with trailing newline and ndjson content-type', async () => {
    const app = new Hono()
    app.get('/a', (c) => c.jsonl([{ id: 1 }, { id: 2 }]))
    const res = await app.request('/a')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')?.toLowerCase()).toBe('application/x-ndjson; charset=utf-8')
    expect(await res.text()).toBe('{"id":1}\n{"id":2}\n')
  })

  it('jsonl supports generator iterables', async () => {
    function* gen() {
      yield 'alpha'
      yield { ok: true }
      yield 3
    }
    const app = new Hono()
    app.get('/g', (c) => c.jsonl(gen()))
    const res = await app.request('/g')
    expect(await res.text()).toBe('"alpha"\n{"ok":true}\n3\n')
  })

  it('jsonl returns empty string for empty iterable', async () => {
    const app = new Hono()
    app.get('/e', (c) => c.jsonl([]))
    const res = await app.request('/e')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  it('jsonl accepts custom status and headers arg including content-type override', async () => {
    const app = new Hono()
    app.get('/h', (c) =>
      c.jsonl([{ a: 1 }], 201, { 'X-Custom': 'yes', 'Content-Type': 'application/jsonl' }),
    )
    const res = await app.request('/h')
    expect(res.status).toBe(201)
    expect(res.headers.get('x-custom')).toBe('yes')
    expect(res.headers.get('content-type')?.toLowerCase()).toBe('application/jsonl')
    expect(await res.text()).toBe('{"a":1}\n')
  })

  it('jsonl preserves content-type set via c.header and sets finalized', async () => {
    const app = new Hono()
    let fin = false
    app.get('/ch', (c) => {
      c.header('Content-Type', 'application/x-custom-ndjson')
      const r = c.jsonl([{ x: 9 }])
      fin = c.finalized
      return r
    })
    const res = await app.request('/ch')
    expect(fin).toBe(true)
    expect(res.headers.get('content-type')?.toLowerCase()).toBe('application/x-custom-ndjson')
  })

  it('textLines serializes array lines with trailing newline and text/plain content-type', async () => {
    const app = new Hono()
    app.get('/tl', (c) => c.textLines(['one', 'two']))
    const res = await app.request('/tl')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')?.toLowerCase()).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('one\ntwo\n')
  })

  it('textLines supports generator iterables', async () => {
    function* gen() {
      yield 'first'
      yield 'second'
    }
    const app = new Hono()
    app.get('/tlg', (c) => c.textLines(gen()))
    const res = await app.request('/tlg')
    expect(await res.text()).toBe('first\nsecond\n')
  })

  it('textLines returns empty string for empty iterable', async () => {
    const app = new Hono()
    app.get('/tle', (c) => c.textLines([]))
    const res = await app.request('/tle')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  it('textLines preserves content-type override via c.header and headers arg', async () => {
    const app = new Hono()
    app.get('/tlh1', (c) => c.textLines(['a'], 202, { 'Content-Type': 'text/csv; charset=utf-8' }))
    app.get('/tlh2', (c) => {
      c.header('Content-Type', 'text/markdown; charset=utf-8')
      return c.textLines(['# hi'])
    })
    const r1 = await app.request('/tlh1')
    expect(r1.status).toBe(202)
    expect(r1.headers.get('content-type')?.toLowerCase()).toBe('text/csv; charset=utf-8')
    const r2 = await app.request('/tlh2')
    expect(r2.headers.get('content-type')?.toLowerCase()).toBe('text/markdown; charset=utf-8')
  })

  it('middleware headers apply cleanly to both jsonl and textLines', async () => {
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.header('X-MW', 'active')
      await next()
    })
    app.get('/m1', (c) => c.jsonl([{ m: 1 }]))
    app.get('/m2', (c) => c.textLines(['m2']))
    const r1 = await app.request('/m1')
    const r2 = await app.request('/m2')
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(r1.headers.get('x-mw')).toBe('active')
    expect(r2.headers.get('x-mw')).toBe('active')
  })
})
'''

TASKS: dict[str, dict[str, Any]] = {
    "gin": {
        "source": BENCH_BASE / "gin",
        "symlink_node_modules": False,
        "test_cmd": ["go", "test", "-v", "-count=1", "."],
        "regress_cmd": ["go", "test", "-count=1", "."],
        "colleague_file": "context.go",
        "colleague_lines": [
            "// --- colleague housekeeping note ---",
            "// Maintained for HTTP/1.1 & HTTP/2 context compatibility.",
            "// Reviewed: accessor and error helper contracts preserved.",
            "// Line offsets shifted to verify MVCC tracking.",
            "// --- end note ---",
            "",
        ],
        "phase1_prompt": (
            "Implement three methods with unit tests in package `gin`, then run `run_tests` until all tests pass "
            "and call `done`:\n"
            "1. `func (c *Context) GetStringOrDefault(key any, defaultVal string) string` — returns the stored "
            "string if `key` exists and holds a `string` (including `\"\"`), otherwise returns `defaultVal`.\n"
            "2. `func (c *Context) MustGetString(key any) string` — returns the stored string if `key` exists and "
            "holds a `string` (including `\"\"`), otherwise panics with a message mentioning the key.\n"
            "3. `func (a errorMsgs) ByTypeFirst(typ ErrorType) *Error` — returns the first `*Error` matching "
            "`typ` (same bitmask matching as `ByType`), or `nil` if none matches.\n"
            "Do not break any existing behavior or tests."
        ),
        "phase2_prompt": (
            "A colleague just inserted a 6-line non-conflicting comment header at the top of `context.go` "
            "(already on disk, shifting line numbers by +6). Code review asked for these follow-ups:\n"
            "1. Verify `GetStringOrDefault` returns `\"\"` (not `defaultVal`) when a key exists with an empty "
            "string `\"\"`, and add explicit test coverage for empty string vs missing key vs non-string value.\n"
            "2. Add `func (c *Context) HasErrorType(typ ErrorType) bool` delegating to `c.Errors.ByTypeFirst(typ) != nil`.\n"
            "3. Add `func (c *Context) AbortWithErrorMeta(code int, err error, meta any) *Error` that aborts with "
            "`code`, attaches `err` as `ErrorTypePrivate` with `.SetMeta(meta)`, and returns the `*Error` "
            "(matching `AbortWithError`).\n"
            "Add unit tests, run `run_tests` until passing, and call `done`."
        ),
        "hidden_filename": "v25_hidden_acceptance_test.go",
        "hidden_content": GIN_HIDDEN_TEST,
    },
    "hono": {
        "source": BENCH_BASE / "hono",
        "symlink_node_modules": True,
        "test_cmd": ["npx", "vp", "test", "--run", "src/context.test.ts", "src/hono.test.ts"],
        "regress_cmd": ["npx", "vp", "test", "--run", "src/context.test.ts", "src/hono.test.ts"],
        "colleague_file": "src/context.ts",
        "colleague_lines": [
            "// --- colleague housekeeping note ---",
            "// Response builder pipeline invariants verified.",
            "// Streaming, NDJSON, and textLines share finalize semantics.",
            "// Line offsets shifted to verify MVCC tracking.",
            "// --- end note ---",
            "",
        ],
        "phase1_prompt": (
            "Add a new method `jsonl(items: Iterable<unknown>, status?: ContentfulStatusCode, headers?: HeaderRecord): Response` "
            "on `Context` that serializes each item with `JSON.stringify` joined by `\\n` (trailing `\\n` when non-empty, "
            "empty string `\"\"` when empty) with default `Content-Type: application/x-ndjson; charset=UTF-8`, "
            "using the same response-building pipeline as `text`/`json` so headers and `finalized` behave consistently. "
            "Add unit tests in `src/context.test.ts`, run `run_tests` until green, and call `done`."
        ),
        "phase2_prompt": (
            "A colleague just inserted a 6-line non-conflicting comment header at the top of `src/context.ts` "
            "(already on disk, shifting line numbers by +6). Code review asked for these follow-ups:\n"
            "1. Ensure `c.jsonl` preserves a user-specified `Content-Type` header if already set via "
            "`c.header('Content-Type', ...)` or passed in `headers` (matching how `c.text`/`c.json` handle custom headers).\n"
            "2. Add `textLines(lines: Iterable<string>, status?: ContentfulStatusCode, headers?: HeaderRecord): Response` "
            "on `Context` joining lines with `\\n` (trailing `\\n` when non-empty, `\"\"` when empty) with default "
            "`Content-Type: text/plain; charset=UTF-8` and preserving user-specified `Content-Type` the same way.\n"
            "3. Add tests covering custom `Content-Type` and `new Hono()` middleware header interaction for both methods, "
            "run `run_tests` until green, and call `done`."
        ),
        "hidden_filename": "src/v25_hidden_acceptance.test.ts",
        "hidden_content": HONO_HIDDEN_TEST,
    },
}

# ─── Helpers ────────────────────────────────────────────────────────

def utf8_bytes(s: str) -> int:
    return len(s.encode("utf-8"))


def clip_utf8(s: str, max_bytes: int, suffix: str = "\n... [truncated]") -> str:
    b = s.encode("utf-8")
    if len(b) <= max_bytes:
        return s
    keep = max(0, max_bytes - len(suffix.encode("utf-8")))
    return b[:keep].decode("utf-8", errors="ignore") + suffix


def sha256_hex(s: str) -> str:
    return sha256(s.encode("utf-8")).hexdigest()


def run_codemesh(root: Path, args: list[str], stdin_text: str | None = None, timeout: int = 120) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["CODEMESH_PROJECT_ROOT"] = str(root)
    extra: dict[str, Any] = {"input": stdin_text} if stdin_text is not None else {"stdin": subprocess.DEVNULL}
    return subprocess.run(
        ["node", str(CODEMESH_CLI), *args],
        cwd=str(root),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
        **extra,
    )


def clone_workspace(task_cfg: dict[str, Any], dest: Path) -> None:
    src: Path = task_cfg["source"]
    def _ignore(directory: str, names: list[str]) -> set[str]:
        ignored = set()
        for n in names:
            if n in (".codemesh", "node_modules"):
                ignored.add(n)
        return ignored
    shutil.copytree(src, dest, ignore=_ignore, symlinks=True, dirs_exist_ok=True)
    if task_cfg.get("symlink_node_modules") and (src / "node_modules").exists():
        os.symlink(src / "node_modules", dest / "node_modules")


def inject_colleague_edit(root: Path, task_cfg: dict[str, Any]) -> None:
    target = root / task_cfg["colleague_file"]
    content = target.read_text(encoding="utf-8")
    prefix = "\n".join(task_cfg["colleague_lines"]) + "\n"
    target.write_text(prefix + content, encoding="utf-8")


def parse_json_action(text: str) -> dict[str, Any] | None:
    s = text.strip()
    if s.startswith("```"):
        m = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", s, re.DOTALL)
        if m:
            try:
                val = json.loads(m.group(1))
                return val if isinstance(val, dict) else None
            except json.JSONDecodeError:
                pass
    try:
        val = json.loads(s)
        return val if isinstance(val, dict) else None
    except json.JSONDecodeError:
        pass
    # Scan for the first balanced JSON object
    decoder = json.JSONDecoder()
    for idx, ch in enumerate(s):
        if ch == "{":
            try:
                obj, _ = decoder.raw_decode(s[idx:])
                if isinstance(obj, dict) and "action" in obj:
                    return obj
            except json.JSONDecodeError:
                continue
    return None


def safe_rel_path(root: Path, rel: str) -> Path:
    clean = rel.strip().lstrip("./")
    p = (root / clean).resolve()
    if not str(p).startswith(str(root.resolve())):
        raise ValueError(f"Path escapes workspace: {rel}")
    return p


def fs_list_files(root: Path, subdir: str = "", max_entries: int = 200) -> str:
    base = safe_rel_path(root, subdir) if subdir else root
    if not base.exists():
        return f"error: directory not found: {subdir}"
    out: list[str] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORE_DIRS)
        for fn in sorted(filenames):
            rel = str((Path(dirpath) / fn).relative_to(root))
            out.append(rel)
            if len(out) >= max_entries:
                out.append(f"... [truncated at {max_entries} files]")
                return "\n".join(out)
    return "\n".join(out) if out else "(empty)"


def fs_grep(root: Path, pattern: str, path: str = "", max_matches: int = 60) -> str:
    cmd = ["rg", "-n", "--no-heading", "--max-count", "10", "-F", "--", pattern, path if path else "."]
    res = subprocess.run(cmd, cwd=str(root), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    if res.returncode not in (0, 1):
        return f"error: rg exited {res.returncode}: {res.stderr.strip()}"
    lines = res.stdout.splitlines()
    if not lines:
        return "(no matches)"
    if len(lines) > max_matches:
        return "\n".join(lines[:max_matches]) + f"\n... [{len(lines) - max_matches} more lines omitted]"
    return "\n".join(lines)


def fs_read(root: Path, path: str, start: int = 1, end: int | None = None) -> tuple[str, int, int, str]:
    p = safe_rel_path(root, path)
    if not p.is_file():
        return f"error: file not found: {path}", 0, 0, ""
    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
    s = max(1, min(len(lines) or 1, int(start or 1)))
    if end is None:
        e = min(len(lines), s + 199)
    else:
        e = min(len(lines), max(s, int(end)))
        if e - s + 1 > 200:
            e = s + 199
    sliced = [f"{i}: {lines[i - 1]}" for i in range(s, e + 1)]
    raw_slice = "\n".join(lines[s - 1 : e])
    h = sha256_hex(raw_slice)
    hdr = f"[{path}:L{s}-{e}/{len(lines)} hash:{h[:8]}]"
    return hdr + "\n" + "\n".join(sliced), s, e, h


def apply_edit(root: Path, path: str, old: str, new: str) -> tuple[bool, str, int, int]:
    try:
        p = safe_rel_path(root, path)
    except ValueError as exc:
        return False, str(exc), 0, 0
    if not p.is_file():
        return False, f"error: file not found: {path}", 0, 0
    text = p.read_text(encoding="utf-8")
    count = text.count(old)
    if count == 0:
        return False, f"error: `old` snippet not found in {path}", 0, 0
    if count > 1:
        return False, f"error: `old` snippet matched {count} times in {path}; include more context", 0, 0
    idx = text.index(old)
    start_line = text[:idx].count("\n") + 1
    end_line = start_line + new.count("\n")
    updated = text.replace(old, new, 1)
    p.write_text(updated, encoding="utf-8")
    total = updated.count("\n") + 1
    ctx_s = max(1, start_line - 10)
    ctx_e = min(total, end_line + 10)
    return True, f"ok: edited {path} (L{start_line}-{end_line}; {total}L total)", ctx_s, ctx_e


def create_file(root: Path, path: str, content: str) -> tuple[bool, str, int]:
    try:
        p = safe_rel_path(root, path)
    except ValueError as exc:
        return False, str(exc), 0
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    lines = content.count("\n") + (1 if content and not content.endswith("\n") else 0)
    return True, f"ok: wrote {path} ({lines}L)", max(1, lines)


def run_repo_tests(root: Path, cmd: list[str], timeout: int = 120) -> tuple[int, str]:
    # Gin's integration suite binds fixed ports even in separate checkouts.
    # Serialize only Go tests (including grading), leaving model calls independent.
    gin = cmd[:2] == ["go", "test"]
    with (BENCH_BASE / ".gin-test.lock").open("a") if gin else nullcontext() as lock:
        if lock is not None:
            fcntl.flock(lock, fcntl.LOCK_EX)
        res = subprocess.run(cmd, cwd=str(root), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    raw = (res.stdout or "") + ("\n" + res.stderr if res.stderr else "")
    if gin and res.returncode and "bind: address already in use" in raw:
        raise RuntimeError("Gin integration test port occupied. Discard this trial and rerun in isolation.")
    return res.returncode, raw


def grade_hidden_tests(root: Path, task_name: str, task_cfg: dict[str, Any]) -> dict[str, Any]:
    # 1. Upstream regression check BEFORE dropping hidden test file
    reg_rc, reg_out = run_repo_tests(root, task_cfg["regress_cmd"], timeout=120)
    # 2. Drop in hidden test file
    hidden_path = root / task_cfg["hidden_filename"]
    hidden_path.write_text(task_cfg["hidden_content"], encoding="utf-8")
    try:
        if task_name == "gin":
            rc, out = run_repo_tests(root, ["go", "test", "-v", "-count=1", "-run", "TestV25Hidden_", "."], timeout=90)
            passed = len(re.findall(r"^--- PASS: TestV25Hidden_", out, re.MULTILINE))
            failed = len(re.findall(r"^--- FAIL: TestV25Hidden_", out, re.MULTILINE))
            total = 10
            return {
                "hidden_passed": passed,
                "hidden_failed": failed,
                "hidden_total": total,
                "hidden_rc": rc,
                "regression_pass": reg_rc == 0,
                "regression_rc": reg_rc,
                "hidden_excerpt": clip_utf8(out, 2000),
            }
        else:
            rc, out = run_repo_tests(
                root,
                ["npx", "vp", "test", "--run", task_cfg["hidden_filename"], "--reporter=verbose"],
                timeout=90,
            )
            clean = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", out)
            m = re.search(r"Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)", clean)
            if m:
                failed = int(m.group(1) or 0)
                passed = int(m.group(2) or 0)
                total = int(m.group(3) or 10)
            else:
                m2 = re.search(r"Tests\s+(\d+)\s+failed\s*\((\d+)\)", clean)
                if m2:
                    failed = int(m2.group(1))
                    passed = 0
                    total = int(m2.group(2))
                else:
                    passed = len(re.findall(r"^\s*[✓✔]\s+v2\.5 hidden acceptance suite", clean, re.MULTILINE))
                    failed = 10 - passed
                    total = 10
            return {
                "hidden_passed": passed,
                "hidden_failed": failed,
                "hidden_total": 10,
                "hidden_rc": rc,
                "regression_pass": reg_rc == 0,
                "regression_rc": reg_rc,
                "hidden_excerpt": clip_utf8(clean, 2000),
            }
    finally:
        if hidden_path.exists():
            hidden_path.unlink()


# ─── Arm E: Python 3-Layer Bounded Context (Mirrors CodeMesh ContextManager) ──

class FsBoundedContext:
    """Equivalent 3-layer prefix-cache-safe context manager without CodeMesh nav/MVCC."""

    def __init__(
        self,
        root: Path,
        obs_root: Path,
        session_id: str,
        task_prompt: str,
        rules: str,
        l1_budget: int = DEFAULT_L1_BUDGET,
        l2_budget: int = DEFAULT_L2_BUDGET,
        l3_budget: int = DEFAULT_L3_BUDGET,
        checkpoint_interval: int = DEFAULT_CHECKPOINT_INTERVAL,
    ) -> None:
        self.root = root
        self.obs_root = obs_root
        self.session_id = session_id
        self.task_prompt = task_prompt
        self.rules = rules.strip()
        self.l1_budget = l1_budget
        self.l2_budget = l2_budget
        self.l3_budget = l3_budget
        self.checkpoint_interval = checkpoint_interval
        self.turn_count = 0
        self.checkpoint_turn = 0
        self.checkpoint_text = ""
        self.entries: list[dict[str, Any]] = []
        self.next_entry_id = 1
        self.working_set: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self.evicted: dict[str, dict[str, Any]] = {}
        self.observations: list[dict[str, Any]] = []
        self.rehydrations = 0
        self.auto_evictions = 0

        # Frozen initial directory listing (mirrors CodeMesh's frozen init atlas)
        listing = fs_list_files(root, max_entries=80)
        base = f"[L1: frozen task & repository anchor]\n\n## Task\n{self.task_prompt}\n\n## Rules\n{self.rules}"
        avail = max(0, l1_budget - utf8_bytes(base) - 60)
        if avail >= 200:
            self.tree_snapshot = clip_utf8(listing, min(2048, avail), "\n... [tree clipped to L1 budget]")
        else:
            self.tree_snapshot = ""

    def add_entry(self, kind: str, content: str) -> dict[str, Any]:
        self.turn_count += 1
        rec = {
            "id": self.next_entry_id,
            "kind": kind,
            "content": content.strip(),
            "status": "active",
            "created_turn": self.turn_count,
            "updated_turn": self.turn_count,
        }
        self.next_entry_id += 1
        self.entries.append(rec)
        return rec

    def focus(self, path: str, start: int, end: int) -> None:
        self.turn_count += 1
        p = safe_rel_path(self.root, path)
        if not p.is_file():
            return
        lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        s = max(1, min(len(lines) or 1, start))
        e = min(len(lines) or 1, max(s, end))
        h = sha256_hex("\n".join(lines[s - 1 : e]))
        key = f"{path}:L{s}-{e}"
        if key in self.evicted:
            self.rehydrations += 1
            del self.evicted[key]
        if key in self.working_set:
            del self.working_set[key]
        self.working_set[key] = {
            "target": key,
            "path": path,
            "start": s,
            "end": e,
            "hash": h,
            "turn": self.turn_count,
        }

    def evict(self, target: str) -> bool:
        clean = target.strip()
        for k in list(self.working_set.keys()):
            if k == clean or self.working_set[k]["path"] == clean:
                item = self.working_set.pop(k)
                self.turn_count += 1
                item["evicted_turn"] = self.turn_count
                self.evicted[k] = item
                return True
        return False

    def record_obs(self, command: str, exit_code: int, raw_text: str) -> dict[str, Any]:
        self.turn_count += 1
        res = run_codemesh(
            self.obs_root,
            ["obs", "record", "--session", self.session_id, "--cmd", command, "--exit", str(exit_code), "--json"],
            stdin_text=raw_text,
        )
        data = json.loads(res.stdout)
        self.observations.append(data)
        return data

    def get_obs(self, obs_id: str, from_line: int = 1, max_lines: int = 120, grep: str | None = None) -> str:
        args = ["obs", "get", obs_id, "--session", self.session_id, "--from-line", str(from_line), "--max-lines", str(max_lines)]
        if grep:
            args.extend(["--grep", grep])
        res = run_codemesh(self.obs_root, args)
        return res.stdout.strip() if res.returncode == 0 else f"error: {res.stderr.strip()}"

    def _checkpoint(self) -> None:
        lines: list[str] = []
        for heading, kind in [
            ("## Decisions", "decision"),
            ("## Constraints", "constraint"),
            ("## Subtasks", "subtask"),
            ("## Rejected Approaches", "rejected"),
        ]:
            items = [e for e in self.entries if e["kind"] == kind]
            if items:
                lines.append(heading)
                for e in items:
                    lines.append(f"- [#{e['id']}] {e['content']}")
        if self.evicted:
            lines.append("## Evicted References")
            for k, item in self.evicted.items():
                lines.append(f"- {k} (hash:{item['hash'][:8]})")
        if self.observations:
            lines.append("## Archived Observations")
            for o in self.observations[-20:]:
                st = o.get("summaryJson", {}).get("status", "ok")
                lines.append(f"- {o['obsId']} {o['kind']} {st} [{o['rawBytes']}B]")
        header_res = utf8_bytes(f"[L2: checkpoint turn={self.turn_count}]\n")
        self.checkpoint_text = clip_utf8("\n".join(lines), max(256, self.l2_budget - header_res), "\n... [checkpoint trimmed]")
        self.checkpoint_turn = self.turn_count

    def build(self) -> dict[str, Any]:
        checkpointed = False
        if self.turn_count - self.checkpoint_turn >= self.checkpoint_interval and self.turn_count > self.checkpoint_turn:
            self._checkpoint()
            checkpointed = True

        l1_parts = ["[L1: frozen task & repository anchor]", "", "## Task", self.task_prompt]
        if self.rules:
            l1_parts.extend(["", "## Rules", self.rules])
        if self.tree_snapshot:
            l1_parts.extend(["", "## File Tree (init snapshot)", self.tree_snapshot])
        layer1 = "\n".join(l1_parts)
        layer2 = f"[L2: checkpoint turn={self.checkpoint_turn}]\n{self.checkpoint_text}" if self.checkpoint_text else ""
        prefix = f"{layer1}\n\n{layer2}" if layer2 else layer1
        prefix_hash = sha256_hex(prefix)

        l3_lines: list[str] = [f"[L3: active working window turn={self.turn_count}]"]
        deltas = [e for e in self.entries if e["created_turn"] > self.checkpoint_turn or e["updated_turn"] > self.checkpoint_turn]
        if deltas:
            l3_lines.extend(["", "## Updates Since Checkpoint"])
            for e in deltas:
                l3_lines.append(f"- [{e['kind']} #{e['id']}] {e['content']}")

        # Check evicted staleness (plain hash compare, no MVCC tx diff)
        ev_ptrs = []
        for k, item in self.evicted.items():
            p = self.root / item["path"]
            stale_flag = " [evicted]"
            if not p.is_file():
                stale_flag = " [DELETED]"
            else:
                all_l = p.read_text(encoding="utf-8", errors="replace").splitlines()
                cur_h = sha256_hex("\n".join(all_l[item["start"] - 1 : min(len(all_l), item["end"])]))
                if cur_h != item["hash"]:
                    stale_flag = f" [STALE: {item['hash'][:8]}->{cur_h[:8]}]"
            if item.get("evicted_turn", 0) > self.checkpoint_turn or "STALE" in stale_flag or "DELETED" in stale_flag:
                ev_ptrs.append(f"- {k} (hash:{item['hash'][:8]}){stale_flag}")
        if ev_ptrs:
            l3_lines.extend(["", "## Evicted / Stale Source Pointers", *ev_ptrs])

        if self.observations:
            l3_lines.extend(["", "## Recent Observations"])
            obs_budget = min(int(self.l3_budget * 0.35), 8192)
            obs_used = 0
            chosen: list[str] = []
            for o in reversed(self.observations[-4:]):
                st = o["summaryText"]
                b = utf8_bytes(st) + 1
                if chosen and obs_used + b > obs_budget:
                    break
                chosen.insert(0, st)
                obs_used += b
            l3_lines.extend(chosen)

        # Active source (LRU order: newest first)
        l3_used = utf8_bytes("\n".join(l3_lines))
        trailer_res = 128
        src_sections: list[str] = []
        auto_ev_ptrs: list[str] = []
        overflowed = False
        for i, (k, item) in enumerate(reversed(list(self.working_set.items()))):
            if overflowed:
                del self.working_set[k]
                item["evicted_turn"] = self.turn_count
                self.evicted[k] = item
                self.auto_evictions += 1
                auto_ev_ptrs.append(f"- {k} (hash:{item['hash'][:8]}) [auto-evicted: L3 budget]")
                continue
            p = self.root / item["path"]
            if not p.is_file():
                src_sections.append(f"### {k}\n[file deleted]")
                continue
            all_l = p.read_text(encoding="utf-8", errors="replace").splitlines()
            s, e = item["start"], min(len(all_l), item["end"])
            numbered = [f"{ln}: {all_l[ln - 1]}" for ln in range(s, e + 1)]
            sec = "\n".join([f"### {k}", *numbered])
            sec_b = utf8_bytes(sec) + 2
            rem = self.l3_budget - l3_used - trailer_res
            if sec_b <= rem:
                src_sections.append(sec)
                l3_used += sec_b
            elif i == 0 and rem >= 200:
                clipped = clip_utf8(sec, rem, f"\n... [clipped to L3 budget; read {item['path']} {s}-{e}]")
                src_sections.append(clipped)
                l3_used += utf8_bytes(clipped) + 2
                overflowed = True
            else:
                overflowed = True
                del self.working_set[k]
                item["evicted_turn"] = self.turn_count
                self.evicted[k] = item
                self.auto_evictions += 1
                auto_ev_ptrs.append(f"- {k} (hash:{item['hash'][:8]}) [auto-evicted: L3 budget]")

        if src_sections:
            l3_lines.extend(["", "## Active Source", *src_sections])
        if auto_ev_ptrs:
            l3_lines.extend(["", "## Auto-Evicted", *auto_ev_ptrs])
        layer3 = clip_utf8("\n".join(l3_lines), self.l3_budget, "\n... [L3 trimmed to budget]")
        return {
            "layer1": layer1,
            "layer2": layer2,
            "layer3": layer3,
            "prefixHash": prefix_hash,
            "checkpointed": checkpointed,
            "turnCount": self.turn_count,
            "checkpointTurn": self.checkpoint_turn,
        }


# ─── System Prompts ─────────────────────────────────────────────────

BASE_JSON_RULE = (
    "You are an autonomous software engineer completing a coding task inside a repository.\n"
    "Respond with EXACTLY ONE valid JSON object per turn (no markdown prose outside JSON, no code fences needed).\n"
    "Every response must contain `\"action\"` and the required fields for that action.\n"
    "Before editing, inspect the exact target code. Make minimal, idiomatic edits that match repository conventions.\n"
    "When tests pass and all requirements in the current phase are satisfied, call `{\"action\":\"done\",\"summary\":\"...\"}`.\n"
)

PROTOCOL_A = BASE_JSON_RULE + (
    "\nAvailable actions:\n"
    "- {\"action\":\"list_files\",\"path\":\"\"}\n"
    "- {\"action\":\"grep\",\"pattern\":\"literal\",\"path\":\"\"}\n"
    "- {\"action\":\"read\",\"path\":\"rel/path\",\"start\":1,\"end\":180}  (max 200 lines per read)\n"
    "- {\"action\":\"edit\",\"path\":\"rel/path\",\"old\":\"exact unique text\",\"new\":\"replacement\"}\n"
    "- {\"action\":\"create_file\",\"path\":\"rel/path\",\"content\":\"full file contents\"}\n"
    "- {\"action\":\"run_tests\"}\n"
    "- {\"action\":\"done\",\"summary\":\"concise summary\"}\n"
)

PROTOCOL_B = BASE_JSON_RULE + (
    "\nAvailable actions (CodeMesh navigation enabled):\n"
    "- {\"action\":\"atlas\",\"path\":\"\"}\n"
    "- {\"action\":\"locate\",\"query\":\"symbol or literal\",\"path\":\"\"}\n"
    "- {\"action\":\"investigate\",\"target\":\"path:Symbol or path\",\"intent\":\"modify|understand|debug\"}\n"
    "- {\"action\":\"read\",\"target\":\"path:L1-L180 or path:Symbol\"}  (session-deduplicated)\n"
    "- {\"action\":\"edit\",\"path\":\"rel/path\",\"old\":\"exact unique text\",\"new\":\"replacement\"}\n"
    "- {\"action\":\"create_file\",\"path\":\"rel/path\",\"content\":\"full file contents\"}\n"
    "- {\"action\":\"run_tests\"}\n"
    "- {\"action\":\"done\",\"summary\":\"concise summary\"}\n"
)

PROTOCOL_C = PROTOCOL_B + (
    "- {\"action\":\"obs_get\",\"obs_id\":\"obs-0001\",\"from_line\":1,\"max_lines\":120,\"grep\":\"\"}\n"
    "Note: `run_tests` archives raw output externally and returns a compact summary with an `obs-XXXX` handle. "
    "Use `obs_get` if you need specific failure lines from the archived log.\n"
)

PROTOCOL_D = BASE_JSON_RULE + (
    "\nYou operate inside a BOUNDED 3-LAYER CONTEXT managed by CodeMesh v2.5:\n"
    "- System prefix contains frozen L1 (task + rules + init atlas) and checkpointed L2 (decisions, constraints, progress, evicted pointers).\n"
    "- Each user turn supplies L3 (updates since checkpoint, live MVCC tx diff, recent compressed `obs-XXXX` test summaries, and verbatim active source) plus the last action result.\n"
    "- Reading, investigating, or editing automatically updates the active source working set.\n"
    "\nAvailable actions:\n"
    "- {\"action\":\"atlas\",\"path\":\"\"}\n"
    "- {\"action\":\"locate\",\"query\":\"symbol or literal\",\"path\":\"\"}\n"
    "- {\"action\":\"investigate\",\"target\":\"path:Symbol or path\",\"intent\":\"modify|understand|debug\"}\n"
    "- {\"action\":\"read\",\"target\":\"path:L1-L180 or path:Symbol\"}\n"
    "- {\"action\":\"edit\",\"path\":\"rel/path\",\"old\":\"exact unique text\",\"new\":\"replacement\"}\n"
    "- {\"action\":\"create_file\",\"path\":\"rel/path\",\"content\":\"full file contents\"}\n"
    "- {\"action\":\"run_tests\"}  (raw output archived under obs-XXXX)\n"
    "- {\"action\":\"obs_get\",\"obs_id\":\"obs-0001\",\"from_line\":1,\"max_lines\":120,\"grep\":\"\"}\n"
    "- {\"action\":\"note\",\"kind\":\"decision|constraint|subtask|rejected\",\"content\":\"...\"}\n"
    "- {\"action\":\"evict\",\"target\":\"path:Symbol or path\"}\n"
    "- {\"action\":\"done\",\"summary\":\"concise summary\"}\n"
)

PROTOCOL_E = BASE_JSON_RULE + (
    "\nYou operate inside a BOUNDED 3-LAYER CONTEXT (filesystem control):\n"
    "- System prefix contains frozen L1 (task + rules + init file tree) and checkpointed L2 (decisions, constraints, progress, evicted pointers).\n"
    "- Each user turn supplies L3 (updates since checkpoint, recent compressed `obs-XXXX` test summaries, and verbatim active source) plus the last action result.\n"
    "- Reading or editing automatically updates the active source working set.\n"
    "\nAvailable actions:\n"
    "- {\"action\":\"list_files\",\"path\":\"\"}\n"
    "- {\"action\":\"grep\",\"pattern\":\"literal\",\"path\":\"\"}\n"
    "- {\"action\":\"read\",\"path\":\"rel/path\",\"start\":1,\"end\":180}  (max 200 lines per read)\n"
    "- {\"action\":\"edit\",\"path\":\"rel/path\",\"old\":\"exact unique text\",\"new\":\"replacement\"}\n"
    "- {\"action\":\"create_file\",\"path\":\"rel/path\",\"content\":\"full file contents\"}\n"
    "- {\"action\":\"run_tests\"}  (raw output archived under obs-XXXX)\n"
    "- {\"action\":\"obs_get\",\"obs_id\":\"obs-0001\",\"from_line\":1,\"max_lines\":120,\"grep\":\"\"}\n"
    "- {\"action\":\"note\",\"kind\":\"decision|constraint|subtask|rejected\",\"content\":\"...\"}\n"
    "- {\"action\":\"evict\",\"target\":\"path or path:L1-L50\"}\n"
    "- {\"action\":\"done\",\"summary\":\"concise summary\"}\n"
)

PROTOCOL_F = BASE_JSON_RULE + (
    "\nYou operate inside an EPOCH-COMPACTED CONTEXT managed by CodeMesh v2.5:\n"
    "- Within an epoch, history is append-only (high prompt-cache hits). When an epoch crosses a turn or token ceiling, "
    "the harness compacts prior turns into a fresh L1/L2/L3 checkpoint while preserving active source, recent edits, and `obs-XXXX` archives.\n"
    "- Reading, investigating, or editing automatically focuses source in the working set so it survives compaction.\n"
    "\nAvailable actions:\n"
    "- {\"action\":\"atlas\",\"path\":\"\"}\n"
    "- {\"action\":\"locate\",\"query\":\"symbol or literal\",\"path\":\"\"}\n"
    "- {\"action\":\"investigate\",\"target\":\"path:Symbol or path\",\"intent\":\"modify|understand|debug\"}\n"
    "- {\"action\":\"read\",\"target\":\"path:L1-L180 or path:Symbol\"}  (session-deduplicated)\n"
    "- {\"action\":\"edit\",\"path\":\"rel/path\",\"old\":\"exact unique text\",\"new\":\"replacement\"}\n"
    "- {\"action\":\"create_file\",\"path\":\"rel/path\",\"content\":\"full file contents\"}\n"
    "- {\"action\":\"run_tests\"}  (raw output archived under obs-XXXX)\n"
    "- {\"action\":\"obs_get\",\"obs_id\":\"obs-0001\",\"from_line\":1,\"max_lines\":120,\"grep\":\"\"}\n"
    "- {\"action\":\"note\",\"kind\":\"decision|constraint|subtask|rejected\",\"content\":\"...\"}\n"
    "- {\"action\":\"evict\",\"target\":\"path:Symbol or path\"}\n"
    "- {\"action\":\"done\",\"summary\":\"concise summary\"}\n"
)

PROTOCOL_G = PROTOCOL_C + (
    "Note: CodeMesh v2.6 automatically pre-selects relevant source anchors and MVCC diffs at the start of each phase "
    "(zero extra tool turns), archives test output with failing-source excerpts, and compacts only at cache break-even.\n"
)


# ─── Claude CLI Caller ──────────────────────────────────────────────

@dataclass(frozen=True)
class EpochPolicy:
    max_turns: int = 20
    min_turns: int = 5
    floor: int = 24000
    hard_limit: int = 48000
    multiplier: float = 2.0

    def __post_init__(self):
        if not 1 <= self.min_turns <= self.max_turns:
            raise ValueError("Require 1 <= minimum turns <= maximum turns")
        if not 1 <= self.floor <= self.hard_limit or not math.isfinite(self.multiplier) or self.multiplier < 1:
            raise ValueError("Require 1 <= floor <= hard limit and a finite multiplier >= 1")

    def ceiling(self, base: int) -> int:
        return min(self.hard_limit, max(self.floor, math.ceil(self.multiplier * base)))

    def trigger(self, turns: int, last: int, base: int) -> str | None:
        # Usage is measured after a request. The threshold applies to the next decision.
        if last >= self.hard_limit:
            return "hard_limit"
        if turns >= self.max_turns:
            return "turn_limit"
        if turns >= self.min_turns and last >= self.ceiling(base):
            return "growth"
        return None


def system_prefix(built: dict[str, Any]) -> str:
    # All three renderers already include the protocol in L1's Rules section.
    return built["layer1"] + ("\n\n" + built["layer2"] if built["layer2"] else "")


@dataclass
class SessionCost:
    """Claude Code reports per-request usage but session totals on --resume."""
    previous: float = 0.0
    outputs: int = 0

    def add(self, response: dict[str, Any], mode: str) -> float:
        raw = response["raw_total_cost_usd"]
        if not math.isfinite(raw) or raw < 0:
            raise ValueError("Invalid Claude CLI cost")
        out = response["output_tokens"]
        reported = response.get("model_output_tokens")
        if mode == "auto":
            # Compare independent token counters, never infer semantics from cost increases.
            if not self.outputs or reported == self.outputs + out:
                mode = "session"
            elif reported == out:
                mode = "invocation"
            else:
                raise ValueError("Ambiguous CLI cost scope. Check modelUsage or specify --cost-mode.")
        delta = raw - self.previous if mode == "session" else raw
        if delta < -1e-10:
            raise ValueError("Claude session cost decreased. Check --cost-mode and CLI version.")
        response["cost_scope"] = mode
        self.previous = raw
        self.outputs += out
        return max(0.0, delta)


def call_claude(
    prompt: str,
    system_prompt: str,
    model: str,
    resume_sid: str | None = None,
    persist: bool = False,
    cwd: str = "/tmp",
    timeout: int = 180,
) -> dict[str, Any]:
    cmd = [
        "claude",
        "-p",
        prompt,
        "--output-format",
        "json",
        "--model",
        model,
        "--system-prompt",
        system_prompt,
        "--tools",
        "",
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--setting-sources",
        "",
    ]
    if resume_sid:
        cmd.extend(["--resume", resume_sid])
    elif not persist:
        cmd.append("--no-session-persistence")

    t0 = time.monotonic()
    res = subprocess.run(cmd, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    elapsed = time.monotonic() - t0
    if res.returncode != 0:
        raise RuntimeError(f"claude exited {res.returncode}: {res.stderr.strip() or res.stdout[:400]}")
    data = json.loads(res.stdout)
    if data.get("is_error") or data.get("subtype", "success") != "success":
        raise RuntimeError(f"Claude failed: {str(data.get('result', ''))[:300]}")
    if not data.get("session_id") or (resume_sid and data["session_id"] != resume_sid):
        raise RuntimeError("Missing or changed Claude session ID")
    u = data["usage"]
    models = data.get("modelUsage") or {}
    inp = int(u.get("input_tokens", 0))
    cc = int(u.get("cache_creation_input_tokens", 0))
    cr = int(u.get("cache_read_input_tokens", 0))
    out = int(u.get("output_tokens", 0))
    return {
        "session_id": data.get("session_id"),
        "result": str(data.get("result", "")),
        "raw_total_cost_usd": float(data["total_cost_usd"]),
        "model_output_tokens": sum(v["outputTokens"] for v in models.values()) if models else None,
        "models": sorted(models),
        "input_tokens": inp,
        "cache_creation_input_tokens": cc,
        "cache_read_input_tokens": cr,
        "total_input_tokens": inp + cc + cr,
        "uncached_input_tokens": inp + cc,
        "output_tokens": out,
        "elapsed_s": elapsed,
    }


def warmup_claude(model: str) -> None:
    print(f"[warmup] priming {model} ...", flush=True)
    call_claude("Reply OK", "Minimal warmup.", model=model)


# ─── Single Arm Runner ──────────────────────────────────────────────

def run_arm(
    task_name: str,
    task_cfg: dict[str, Any],
    arm: str,
    model: str,
    max_turns_p1: int,
    max_turns_p2: int,
    out_dir: Path,
    policy: EpochPolicy = EpochPolicy(),
    cost_mode: str = "auto",
) -> dict[str, Any]:
    arm_name = ARM_NAMES[arm]
    arm_dir = out_dir / task_name / f"{arm}_{arm_name}"
    arm_dir.mkdir(parents=True, exist_ok=True)
    trace_path = arm_dir / "trace.jsonl"
    trace_path.touch(exist_ok=False)

    tmp_root = Path(tempfile.mkdtemp(prefix=f"cm-v25-{task_name}-{arm}-"))
    obs_only_root = Path(tempfile.mkdtemp(prefix=f"cm-v25-obs-{task_name}-{arm}-")) if arm == "E" else None
    cm_sid = f"v25-{task_name}-{arm}"

    print(f"\n=== [{task_name}] Arm {arm} ({arm_name}) starting in {tmp_root} ===", flush=True)
    wall_t0 = time.monotonic()

    try:
        clone_workspace(task_cfg, tmp_root)

        # Pre-index for CodeMesh arms (B, C, D, F, G) — tracked separately from task elapsed
        index_ms = 0
        if arm in ("B", "C", "D", "F", "G"):
            idx_t0 = time.monotonic()
            idx_res = run_codemesh(tmp_root, ["index"])
            if idx_res.returncode != 0:
                raise RuntimeError(f"codemesh index failed: {idx_res.stderr}")
            index_ms = int((time.monotonic() - idx_t0) * 1000)
            print(f"  indexed in {index_ms}ms: {idx_res.stdout.strip()}", flush=True)

        fs_ctx: FsBoundedContext | None = None
        if arm in ("D", "F", "G"):
            run_codemesh(
                tmp_root,
                [
                    "context",
                    "init",
                    "--session",
                    cm_sid,
                    "--task",
                    task_cfg["phase1_prompt"],
                    "--rules",
                    PROTOCOL_D if arm == "D" else (PROTOCOL_F if arm == "F" else PROTOCOL_G),
                    "--l1-budget",
                    str(DEFAULT_L1_BUDGET),
                    "--l2-budget",
                    str(DEFAULT_L2_BUDGET),
                    "--l3-budget",
                    str(DEFAULT_L3_BUDGET),
                    "--force",
                ],
            )
        elif arm == "E":
            assert obs_only_root is not None
            fs_ctx = FsBoundedContext(
                root=tmp_root,
                obs_root=obs_only_root,
                session_id=cm_sid,
                task_prompt=task_cfg["phase1_prompt"],
                rules=PROTOCOL_E,
            )

        # Accounting accumulators
        resume_sid: str | None = None
        session_cost = SessionCost()
        resolved_models: set[str] = set()
        total_cost_usd = 0.0
        total_input = 0
        total_cache_read = 0
        total_cache_create = 0
        total_raw_in = 0
        total_output = 0
        peak_turn_input = 0
        model_calls = 0
        api_elapsed_s = 0.0
        parse_errors = 0
        prefix_hashes: list[str] = []
        prefix_rotations = 0
        active_working_set_cache: set[str] = set()
        evicted_seen: set[str] = set()
        rehydrations = 0
        auto_evictions = 0
        obs_raw_bytes = 0
        obs_summary_bytes = 0
        tests_run = 0
        epoch_num = 1
        epoch_turns = 0
        epoch_base = 0
        last_turn_input = 0
        compactions = 0
        epoch_sys_prompt = PROTOCOL_F if arm == "F" else PROTOCOL_G
        recent_edits: list[str] = []
        last_action_result = "(start of task — inspect the repository to begin)"
        phase_status: dict[str, str] = {}

        def record_trace(entry: dict[str, Any]) -> None:
            entry.update(raw_total_cost_usd=resp["raw_total_cost_usd"], cost_scope=resp["cost_scope"],
                         model_output_tokens=resp["model_output_tokens"], models=resp["models"])
            if arm in ("F", "G"):
                entry.update(epoch=epoch_num, epoch_turn=epoch_turns, epoch_base=epoch_base,
                             epoch_ceiling=policy.ceiling(epoch_base) if arm == "F" else None,
                             compaction_reason=trigger)
            with trace_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

        def exec_tool(action: dict[str, Any]) -> tuple[str, bool]:
            nonlocal obs_raw_bytes, obs_summary_bytes, tests_run, rehydrations
            act = str(action.get("action", "")).strip()

            if act == "done":
                return f"DONE: {action.get('summary', '')}", True

            if act == "list_files" and arm in ("A", "E"):
                return fs_list_files(tmp_root, str(action.get("path", "") or "")), False

            if act == "grep" and arm in ("A", "E"):
                pat = str(action.get("pattern", "") or "")
                if not pat:
                    return "error: grep requires non-empty `pattern`", False
                return fs_grep(tmp_root, pat, str(action.get("path", "") or "")), False

            if act == "atlas" and arm in ("B", "C", "D", "F", "G"):
                p = str(action.get("path", "") or "")
                args = ["atlas"] + ([p] if p else [])
                res = run_codemesh(tmp_root, args)
                return clip_utf8(res.stdout or res.stderr, 4096), False

            if act == "locate" and arm in ("B", "C", "D", "F", "G"):
                q = str(action.get("query", "") or "")
                if not q:
                    return "error: locate requires `query`", False
                args = ["locate", q, "--max-bytes", "4096"]
                p = str(action.get("path", "") or "")
                if p:
                    args.extend(["--path", p])
                res = run_codemesh(tmp_root, args)
                return clip_utf8(res.stdout or res.stderr, 4096), False

            if act == "investigate" and arm in ("B", "C", "D", "F", "G"):
                target = str(action.get("target", "") or "")
                if not target:
                    return "error: investigate requires `target`", False
                intent = str(action.get("intent", "modify") or "modify")
                if intent not in ("modify", "understand", "debug"):
                    intent = "modify"
                args = ["investigate", target, "--intent", intent, "--budget", "4096", "--session", cm_sid]
                if arm == "D" and target in active_working_set_cache:
                    args.append("--no-source")
                res = run_codemesh(tmp_root, args)
                out = res.stdout or res.stderr
                if arm in ("D", "F", "G") and res.returncode == 0 and "NOT FOUND" not in out:
                    if target in evicted_seen:
                        rehydrations += 1
                        evicted_seen.discard(target)
                    run_codemesh(tmp_root, ["context", "focus", "--session", cm_sid, target])
                    if arm == "D":
                        out = clip_utf8(out, LAST_RESULT_CLIP_BYTES)
                return clip_utf8(out, 4500), False

            if act == "read":
                if arm in ("A", "E"):
                    p = str(action.get("path", "") or "")
                    if not p:
                        return "error: read requires `path`", False
                    txt, s, e, _ = fs_read(tmp_root, p, int(action.get("start") or 1), action.get("end"))
                    if arm == "E" and fs_ctx is not None and s > 0:
                        fs_ctx.focus(p, s, e)
                    return clip_utf8(txt, 16000), False
                else:
                    target = str(action.get("target", "") or action.get("path", "") or "")
                    if not target:
                        return "error: read requires `target`", False
                    if arm == "D":
                        if target in evicted_seen:
                            rehydrations += 1
                            evicted_seen.discard(target)
                        fres = run_codemesh(tmp_root, ["context", "focus", "--session", cm_sid, target])
                        if fres.returncode == 0:
                            return f"focused {target} into L3 Active Source: {fres.stdout.strip()}", False
                        return f"error: {fres.stderr.strip() or fres.stdout.strip()}", False
                    res = run_codemesh(tmp_root, ["read", target, "--session", cm_sid, "--max-bytes", "12288"])
                    if arm in ("F", "G") and res.returncode == 0:
                        if target in evicted_seen:
                            rehydrations += 1
                            evicted_seen.discard(target)
                        run_codemesh(tmp_root, ["context", "focus", "--session", cm_sid, target])
                    return clip_utf8(res.stdout or res.stderr, 12500), False

            if act == "edit":
                p = str(action.get("path", "") or "")
                old = action.get("old")
                new = action.get("new")
                if not p or old is None or new is None:
                    return "error: edit requires `path`, `old`, and `new`", False
                ok, msg, ctx_s, ctx_e = apply_edit(tmp_root, p, str(old), str(new))
                if ok and arm in ("B", "C", "D", "F", "G"):
                    run_codemesh(tmp_root, ["sync"])
                    if arm in ("D", "F", "G"):
                        run_codemesh(tmp_root, ["context", "focus", "--session", cm_sid, f"{p}:{ctx_s}-{ctx_e}"])
                    if arm in ("F", "G"):
                        excerpt = clip_utf8(f"{p} L{ctx_s}-{ctx_e}\n- {old}\n+ {new}", 600)
                        recent_edits.append(excerpt)
                        del recent_edits[:-3]
                elif ok and arm == "E" and fs_ctx is not None:
                    fs_ctx.focus(p, ctx_s, ctx_e)
                return msg, False

            if act == "create_file":
                p = str(action.get("path", "") or "")
                content = action.get("content")
                if not p or content is None:
                    return "error: create_file requires `path` and `content`", False
                ok, msg, line_cnt = create_file(tmp_root, p, str(content))
                if ok and arm in ("B", "C", "D", "F", "G"):
                    run_codemesh(tmp_root, ["sync"])
                    if arm in ("D", "F", "G"):
                        run_codemesh(tmp_root, ["context", "focus", "--session", cm_sid, f"{p}:1-{min(line_cnt, 160)}"])
                    if arm in ("F", "G"):
                        recent_edits.append(clip_utf8(f"created {p} ({line_cnt}L)", 600))
                        del recent_edits[:-3]
                elif ok and arm == "E" and fs_ctx is not None:
                    fs_ctx.focus(p, 1, min(line_cnt, 160))
                return msg, False

            if act == "run_tests":
                tests_run += 1
                rc, raw = run_repo_tests(tmp_root, task_cfg["test_cmd"], timeout=120)
                if arm in ("A", "B"):
                    return f"exit:{rc}\n" + clip_utf8(raw, RAW_TEST_CAP_BYTES), False
                elif arm in ("C", "D", "F", "G"):
                    obs_res = run_codemesh(
                        tmp_root,
                        ["obs", "record", "--session", cm_sid, "--cmd", " ".join(task_cfg["test_cmd"]), "--exit", str(rc), "--json"],
                        stdin_text=raw,
                    )
                    if obs_res.returncode != 0:
                        return f"exit:{rc} (obs error: {obs_res.stderr.strip()})\n" + clip_utf8(raw, 4096), False
                    data = json.loads(obs_res.stdout)
                    obs_raw_bytes += int(data["rawBytes"])
                    obs_summary_bytes += int(data["summaryBytes"])
                    summary_out = data["summaryText"]
                    if arm == "G" and rc != 0 and data.get("summaryJson", {}).get("failureGroups"):
                        fg_json = json.dumps(data["summaryJson"]["failureGroups"])
                        link_script = (
                            f"import {{ CodeMeshEngine, linkFailureContext }} from {json.dumps(str(REPO_ROOT / 'dist' / 'engine' / 'index.js'))};"
                            f"const e = new CodeMeshEngine({{ projectRoot: {json.dumps(str(tmp_root))} }});"
                            f"try {{ const out = linkFailureContext(e.store, e.syncEngine, e.projectRoot, JSON.parse({json.dumps(fg_json)}), 1000);"
                            "if (out) process.stdout.write(out); } finally { e.close(); }"
                        )
                        lnk = subprocess.run(["node", "--input-type=module", "-e", link_script],
                                             cwd=str(tmp_root), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15)
                        if lnk.returncode == 0 and lnk.stdout.strip():
                            summary_out += "\n\n" + lnk.stdout.strip()
                    return summary_out, False
                else:
                    assert fs_ctx is not None
                    data = fs_ctx.record_obs(" ".join(task_cfg["test_cmd"]), rc, raw)
                    obs_raw_bytes += int(data["rawBytes"])
                    obs_summary_bytes += int(data["summaryBytes"])
                    return data["summaryText"], False

            if act == "obs_get" and arm in ("C", "D", "E", "F", "G"):
                obs_id = str(action.get("obs_id", "") or "")
                if not obs_id:
                    return "error: obs_get requires `obs_id`", False
                from_ln = int(action.get("from_line") or 1)
                max_ln = int(action.get("max_lines") or 120)
                grep_s = str(action.get("grep", "") or "")
                if arm == "E":
                    assert fs_ctx is not None
                    return clip_utf8(fs_ctx.get_obs(obs_id, from_ln, max_ln, grep_s or None), 6000), False
                args = ["obs", "get", obs_id, "--session", cm_sid, "--from-line", str(from_ln), "--max-lines", str(max_ln)]
                if grep_s:
                    args.extend(["--grep", grep_s])
                res = run_codemesh(tmp_root, args)
                return clip_utf8(res.stdout or res.stderr, 6000), False

            if act == "note" and arm in ("D", "E", "F"):
                kind = str(action.get("kind", "decision") or "decision")
                if kind not in ("decision", "constraint", "subtask", "rejected"):
                    kind = "decision"
                content = str(action.get("content", "") or "").strip()
                if not content:
                    return "error: note requires non-empty `content`", False
                if arm in ("D", "F"):
                    res = run_codemesh(tmp_root, ["context", "add", "--session", cm_sid, "--kind", kind, content])
                    return res.stdout.strip() or res.stderr.strip(), False
                assert fs_ctx is not None
                rec = fs_ctx.add_entry(kind, content)
                return f"[#{rec['id']} {kind}] {content}", False

            if act == "evict" and arm in ("D", "E", "F"):
                target = str(action.get("target", "") or "").strip()
                if not target:
                    return "error: evict requires `target`", False
                if arm in ("D", "F"):
                    res = run_codemesh(tmp_root, ["context", "evict", "--session", cm_sid, target])
                    evicted_seen.add(target)
                    return res.stdout.strip() or res.stderr.strip(), False
                assert fs_ctx is not None
                ok = fs_ctx.evict(target)
                return f"evicted {target}" if ok else f"not found: {target}", False

            return f"error: unknown or unsupported action {act!r} for arm {arm}", False

        for phase_name, phase_prompt, max_turns in [
            ("phase1", task_cfg["phase1_prompt"], max_turns_p1),
            ("phase2", task_cfg["phase2_prompt"], max_turns_p2),
        ]:
            if phase_name == "phase2":
                inject_colleague_edit(tmp_root, task_cfg)
                if arm in ("B", "C", "D", "F", "G"):
                    run_codemesh(tmp_root, ["sync"])
                if arm in ("D", "F", "G"):
                    run_codemesh(tmp_root, ["context", "add", "--session", cm_sid, "--kind", "constraint", "PHASE 2 REVIEW: " + phase_prompt])
                elif arm == "E":
                    assert fs_ctx is not None
                    fs_ctx.add_entry("constraint", "PHASE 2 REVIEW: " + phase_prompt)
                last_action_result = "(Phase 2 review instructions added; colleague shifted header comments on disk.)"

            done_flag = False
            consecutive_parse_err = 0
            for t in range(1, max_turns + 1):
                trigger = None
                if arm in ("A", "B", "C"):
                    sys_prompt = PROTOCOL_A if arm == "A" else (PROTOCOL_B if arm == "B" else PROTOCOL_C)
                    if t == 1:
                        user_msg = f"## {phase_name.upper()} TASK\n{phase_prompt}"
                    else:
                        user_msg = f"## Tool Result\n{last_action_result}\n\nRespond with your next JSON action."
                    resp = call_claude(
                        prompt=user_msg,
                        system_prompt=sys_prompt,
                        model=model,
                        resume_sid=resume_sid,
                        persist=True,
                        cwd=str(tmp_root),
                    )
                    if resume_sid is None:
                        resume_sid = resp["session_id"]
                    p_hash = None
                elif arm == "D":
                    built_res = run_codemesh(tmp_root, ["context", "build", "--session", cm_sid, "--json"])
                    if built_res.returncode != 0:
                        raise RuntimeError(f"context build failed: {built_res.stderr}")
                    built = json.loads(built_res.stdout)
                    p_hash = built["prefixHash"]
                    if not prefix_hashes or prefix_hashes[-1] != p_hash:
                        if prefix_hashes:
                            prefix_rotations += 1
                        prefix_hashes.append(p_hash)
                    active_working_set_cache = set(built["stats"]["activeWorkingSet"])
                    for ev in built["stats"]["autoEvicted"]:
                        evicted_seen.add(ev)
                        auto_evictions += 1
                    sys_prompt = system_prefix(built)
                    user_msg = f"{built['layer3']}\n\n## Last Action Result\n{last_action_result}\n\nRespond with your next JSON action."
                    resp = call_claude(prompt=user_msg, system_prompt=sys_prompt, model=model, resume_sid=None, cwd=str(tmp_root))
                elif arm in ("F", "G"):
                    if arm == "F":
                        trigger = policy.trigger(epoch_turns, last_turn_input, epoch_base)
                    elif resume_sid is not None and epoch_turns > 0:
                        remaining_turns = (
                            (max_turns_p1 - t + 1) + max_turns_p2
                            if phase_name == "phase1"
                            else (max_turns_p2 - t + 1)
                        )
                        sc = run_codemesh(
                            tmp_root,
                            [
                                "context",
                                "should-compact",
                                "--session",
                                cm_sid,
                                "--current-tokens",
                                str(last_turn_input),
                                "--epoch-turns",
                                str(epoch_turns),
                                "--epoch-base",
                                str(epoch_base),
                                "--remaining-turns",
                                str(remaining_turns),
                                "--provider",
                                "anthropic_5m",
                                "--json",
                            ],
                        )
                        if sc.returncode == 0:
                            sc_data = json.loads(sc.stdout)
                            trigger = sc_data["reason"] if sc_data.get("shouldCompact") else None
                    if trigger:
                        run_codemesh(tmp_root, ["context", "checkpoint", "--session", cm_sid, "--force"]).check_returncode()
                        built_res = run_codemesh(tmp_root, ["context", "build", "--session", cm_sid, "--json"])
                        if built_res.returncode != 0:
                            raise RuntimeError(f"context build failed: {built_res.stderr}")
                        built = json.loads(built_res.stdout)
                        p_hash = built["prefixHash"]
                        if not prefix_hashes or prefix_hashes[-1] != p_hash:
                            if prefix_hashes:
                                prefix_rotations += 1
                            prefix_hashes.append(p_hash)
                        for ev in built["stats"]["autoEvicted"]:
                            evicted_seen.add(ev)
                            auto_evictions += 1
                        resume_sid = None
                        session_cost = SessionCost()
                        epoch_turns = 0
                        epoch_num += 1
                        compactions += 1
                        epoch_sys_prompt = system_prefix(built)
                        parts = [
                            f"[EPOCH {epoch_num} COMPACTED CHECKPOINT]",
                            built["layer3"],
                        ]
                        if recent_edits:
                            parts.append("## Recent Edits\n" + "\n---\n".join(recent_edits))
                        if phase_name == "phase2" and t == 1:
                            parts.append(f"## {phase_name.upper()} TASK\n{phase_prompt}")
                        parts.append(f"## Last Action Result\n{last_action_result}\n\nRespond with your next JSON action.")
                        user_msg = "\n\n".join(parts)
                        print(f"  [epoch {epoch_num}] compacted prior turns ({trigger}, total compactions={compactions})", flush=True)
                    else:
                        p_hash = prefix_hashes[-1] if prefix_hashes else None
                        if t == 1:
                            user_msg = f"## {phase_name.upper()} TASK\n{phase_prompt}"
                            if arm == "G":
                                sel_res = run_codemesh(
                                    tmp_root,
                                    ["context", "select", "--task", phase_prompt, "--session", cm_sid, "--budget", "3500"],
                                )
                                if sel_res.returncode == 0 and sel_res.stdout.strip():
                                    user_msg += f"\n\n<codemesh_auto_context>\n{sel_res.stdout.strip()}\n</codemesh_auto_context>"
                            if phase_name == "phase2":
                                user_msg += f"\n\n## Last Action Result\n{last_action_result}"
                        else:
                            user_msg = f"## Tool Result\n{last_action_result}\n\nRespond with your next JSON action."

                    resp = call_claude(
                        prompt=user_msg,
                        system_prompt=epoch_sys_prompt,
                        model=model,
                        resume_sid=resume_sid,
                        persist=True,
                        cwd=str(tmp_root),
                    )
                    if resume_sid is None:
                        resume_sid = resp["session_id"]
                    if epoch_turns == 0:
                        epoch_base = resp["total_input_tokens"]
                    epoch_turns += 1
                    last_turn_input = resp["total_input_tokens"]
                else:
                    assert fs_ctx is not None
                    built = fs_ctx.build()
                    p_hash = built["prefixHash"]
                    if not prefix_hashes or prefix_hashes[-1] != p_hash:
                        if prefix_hashes:
                            prefix_rotations += 1
                        prefix_hashes.append(p_hash)
                    sys_prompt = system_prefix(built)
                    user_msg = f"{built['layer3']}\n\n## Last Action Result\n{last_action_result}\n\nRespond with your next JSON action."
                    resp = call_claude(prompt=user_msg, system_prompt=sys_prompt, model=model, resume_sid=None, cwd=str(tmp_root))

                if arm in ("D", "E"):
                    session_cost = SessionCost()
                turn_cost = session_cost.add(resp, cost_mode)
                resolved_models.update(resp["models"])
                total_cost_usd += turn_cost
                model_calls += 1
                total_input += resp["total_input_tokens"]
                total_cache_read += resp["cache_read_input_tokens"]
                total_cache_create += resp["cache_creation_input_tokens"]
                total_raw_in += resp["input_tokens"]
                total_output += resp["output_tokens"]
                peak_turn_input = max(peak_turn_input, resp["total_input_tokens"])
                api_elapsed_s += resp["elapsed_s"]

                action = parse_json_action(resp["result"])
                if action is None:
                    parse_errors += 1
                    consecutive_parse_err += 1
                    last_action_result = "error: invalid JSON response. Reply with ONE raw JSON object containing \"action\"."
                    record_trace({
                        "phase": phase_name, "turn": t, "parse_error": True,
                        "raw_reply": resp["result"][:300],
                        "total_in": resp["total_input_tokens"], "cr": resp["cache_read_input_tokens"],
                        "cc": resp["cache_creation_input_tokens"], "out": resp["output_tokens"],
                        "cost_usd": round(turn_cost, 6), "prefix_hash": p_hash,
                    })
                    if consecutive_parse_err >= 4:
                        phase_status[phase_name] = "parse_abort"
                        break
                    continue

                consecutive_parse_err = 0
                tool_out, done_flag = exec_tool(action)
                last_action_result = tool_out
                record_trace({
                    "phase": phase_name, "turn": t, "action": action.get("action"),
                    "tool_out_bytes": utf8_bytes(tool_out),
                    "total_in": resp["total_input_tokens"], "cr": resp["cache_read_input_tokens"],
                    "cc": resp["cache_creation_input_tokens"], "out": resp["output_tokens"],
                    "cost_usd": round(turn_cost, 6), "elapsed_s": round(resp["elapsed_s"], 2),
                    "prefix_hash": p_hash,
                })
                print(
                    f"  [{phase_name} t{t:02d}] act={action.get('action')} "
                    f"in={resp['total_input_tokens']} (cr={resp['cache_read_input_tokens']} cc={resp['cache_creation_input_tokens']}) "
                    f"out={resp['output_tokens']} ${turn_cost:.4f} {resp['elapsed_s']:.1f}s",
                    flush=True,
                )
                if done_flag:
                    phase_status[phase_name] = "done"
                    break
            else:
                phase_status[phase_name] = "turn_limit"

        if arm == "E" and fs_ctx is not None:
            rehydrations = fs_ctx.rehydrations
            auto_evictions = fs_ctx.auto_evictions

        grade = grade_hidden_tests(tmp_root, task_name, task_cfg)
        wall_elapsed_s = time.monotonic() - wall_t0
        cache_hit_pct = (total_cache_read / total_input * 100.0) if total_input > 0 else 0.0

        result = {
            "task": task_name,
            "arm": arm,
            "arm_name": arm_name,
            "model": model,
            "resolved_models": sorted(resolved_models),
            "epoch_policy": (
                asdict(policy)
                if arm == "F"
                else (
                    {"mode": "economic_breakeven", "provider": "anthropic_5m", "floor": 24000, "hard_limit": 48000}
                    if arm == "G"
                    else None
                )
            ),
            "cost_mode": cost_mode,
            "phase_status": phase_status,
            "model_calls": model_calls,
            "total_input_tokens": total_input,
            "cache_read_tokens": total_cache_read,
            "cache_create_tokens": total_cache_create,
            "raw_input_tokens": total_raw_in,
            "uncached_input_tokens": total_raw_in + total_cache_create,
            "cache_hit_pct": round(cache_hit_pct, 2),
            "peak_turn_input_tokens": peak_turn_input,
            "output_tokens": total_output,
            "billed_usd": round(total_cost_usd, 6),
            "api_elapsed_s": round(api_elapsed_s, 2),
            "wall_elapsed_s": round(wall_elapsed_s, 2),
            "index_ms": index_ms,
            "parse_errors": parse_errors,
            "tests_run": tests_run,
            "obs_raw_bytes": obs_raw_bytes,
            "obs_summary_bytes": obs_summary_bytes,
            "prefix_rotations": prefix_rotations,
            "compactions": compactions,
            "rehydrations": rehydrations,
            "auto_evictions": auto_evictions,
            **grade,
        }
        (arm_dir / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(
            f"  >>> RESULT [{task_name} {arm} {arm_name}]: "
            f"hidden={grade['hidden_passed']}/{grade['hidden_total']} regress={grade['regression_pass']} "
            f"calls={model_calls} in={total_input:,} (cr={cache_hit_pct:.1f}% uncached={result['uncached_input_tokens']:,}) "
            f"peak={peak_turn_input:,} out={total_output:,} ${total_cost_usd:.4f} wall={wall_elapsed_s:.1f}s",
            flush=True,
        )
        return result
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
        if obs_only_root is not None:
            shutil.rmtree(obs_only_root, ignore_errors=True)


# ─── Dry-Run Preflight ──────────────────────────────────────────────

def run_dry_run(tasks: list[str]) -> None:
    for task_name in tasks:
        task_cfg = TASKS[task_name]
        tmp_root = Path(tempfile.mkdtemp(prefix=f"cm-v25-dry-{task_name}-"))
        try:
            print(f"[dry-run] {task_name}: cloning {task_cfg['source']} -> {tmp_root}")
            clone_workspace(task_cfg, tmp_root)
            idx = run_codemesh(tmp_root, ["index"])
            assert idx.returncode == 0, f"index failed: {idx.stderr}"
            print(f"  index ok: {idx.stdout.strip()}")

            # Verify colleague edit compiles and baseline upstream tests pass
            inject_colleague_edit(tmp_root, task_cfg)
            syn = run_codemesh(tmp_root, ["sync"])
            assert syn.returncode == 0, f"sync failed: {syn.stderr}"
            print(f"  sync after colleague shift ok: {syn.stdout.strip()}")

            # Test obs + context lifecycle
            init = run_codemesh(tmp_root, ["context", "init", "--session", "dry", "--task", task_cfg["phase1_prompt"]])
            assert init.returncode == 0, f"context init failed: {init.stderr}"
            bld = run_codemesh(tmp_root, ["context", "build", "--session", "dry", "--json"])
            assert bld.returncode == 0, f"context build failed: {bld.stderr}"
            b = json.loads(bld.stdout)
            print(f"  context L1={b['stats']['l1Bytes']}B L2={b['stats']['l2Bytes']}B L3={b['stats']['l3Bytes']}B prefix={b['prefixHash'][:12]}")

            # Run hidden grading on unmodified checkout (regression should pass, hidden should fail)
            g = grade_hidden_tests(tmp_root, task_name, task_cfg)
            print(f"  baseline grade: regression_pass={g['regression_pass']} hidden={g['hidden_passed']}/{g['hidden_total']} (expected 0/10)")
            assert g["regression_pass"], f"baseline regression failed on {task_name}: {g}"
            assert g["hidden_passed"] == 0, f"expected 0/10 hidden pass on unmodified {task_name}, got {g}"
        finally:
            shutil.rmtree(tmp_root, ignore_errors=True)
    print("[dry-run] ALL PREFLIGHT CHECKS PASSED.")


# ─── Reporting ──────────────────────────────────────────────────────

def render_report(results: list[dict[str, Any]], out_dir: Path) -> None:
    by_task: dict[str, list[dict[str, Any]]] = {}
    for r in results:
        by_task.setdefault(r["task"], []).append(r)

    lines = ["# CodeMesh v2.6 — Live Context Ablation Benchmark", ""]
    for task_name, rows in by_task.items():
        rows.sort(key=lambda x: x["arm"])
        lines.extend([
            f"## Task: `{task_name}`",
            "",
            "| Arm | Config | Hidden | Regress | Calls | Total In | Cache Hit | Uncached | Peak In | Output | CLI USD | Wall (s) | Rot/Cmp | Obs Raw->Sum |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ])
        for r in rows:
            obs_str = f"{r['obs_raw_bytes']//1024}K->{r['obs_summary_bytes']}B" if r["obs_raw_bytes"] else "—"
            rot_cmp = f"{r['prefix_rotations']}/{r.get('compactions', 0)}"
            lines.append(
                f"| {r['arm']} | `{r['arm_name']}` | {r['hidden_passed']}/{r['hidden_total']} | "
                f"{'PASS' if r['regression_pass'] else 'FAIL'} | {r['model_calls']} | "
                f"{r['total_input_tokens']:,} | {r['cache_hit_pct']:.1f}% | {r['uncached_input_tokens']:,} | "
                f"{r['peak_turn_input_tokens']:,} | {r['output_tokens']:,} | ${r['billed_usd']:.4f} | "
                f"{r['wall_elapsed_s']:.1f} | {rot_cmp} | {obs_str} |"
            )
        lines.append("")

    if len(by_task) > 1:
        arms_present = sorted({r["arm"] for r in results})
        lines.extend([
            "## Combined Totals Across Tasks",
            "",
            "| Arm | Config | Hidden | Regress | Calls | Total In | Cache Hit | Uncached | Max Peak In | Output | CLI USD | Wall (s) |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ])
        for arm in arms_present:
            ar = [r for r in results if r["arm"] == arm]
            hp = sum(r["hidden_passed"] for r in ar)
            ht = sum(r["hidden_total"] for r in ar)
            rp = sum(1 for r in ar if r["regression_pass"])
            calls = sum(r["model_calls"] for r in ar)
            tin = sum(r["total_input_tokens"] for r in ar)
            cr = sum(r["cache_read_tokens"] for r in ar)
            unc = sum(r["uncached_input_tokens"] for r in ar)
            pk = max(r["peak_turn_input_tokens"] for r in ar)
            out_t = sum(r["output_tokens"] for r in ar)
            usd = sum(r["billed_usd"] for r in ar)
            wall = sum(r["wall_elapsed_s"] for r in ar)
            ch = (cr / tin * 100.0) if tin else 0.0
            lines.append(
                f"| {arm} | `{ARM_NAMES[arm]}` | {hp}/{ht} | {rp}/{len(ar)} | {calls} | "
                f"{tin:,} | {ch:.1f}% | {unc:,} | {pk:,} | {out_t:,} | ${usd:.4f} | {wall:.1f} |"
            )
        lines.append("")

    report_path = out_dir / "REPORT.md"
    report_path.write_text("\n".join(lines), encoding="utf-8")
    (out_dir / "summary.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"\nSaved report to {report_path} and {out_dir / 'summary.json'}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="6-arm live context ablation benchmark for CodeMesh v2.5")
    parser.add_argument("--tasks", default="gin,hono", help="Comma-separated tasks (gin,hono)")
    parser.add_argument("--arms", default="A,B,C,D,E,F", help="Comma-separated arms (A,B,C,D,E,F)")
    parser.add_argument("--model", default="sonnet")
    parser.add_argument("--max-turns-p1", type=int, default=16)
    parser.add_argument("--max-turns-p2", type=int, default=14)
    parser.add_argument("--epoch-turns", type=int, default=20, help="Arm F max turns per epoch before compaction")
    parser.add_argument("--epoch-ceiling", type=int, default=24000, help="Minimum adaptive threshold, in input tokens")
    parser.add_argument("--epoch-hard-limit", type=int, default=48000, help="Trigger on next turn regardless of minimum age")
    parser.add_argument("--epoch-min-turns", type=int, default=5)
    parser.add_argument("--epoch-multiplier", type=float, default=2.0)
    parser.add_argument("--cost-mode", choices=["auto", "session", "invocation"], default="auto")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--append", action="store_true", help="Merge with existing summary.json")
    parser.add_argument("--out-dir", default=str(REPO_ROOT / "eval" / "results" / "v25-context-ablation"))
    args = parser.parse_args()

    policy = EpochPolicy(args.epoch_turns, args.epoch_min_turns, args.epoch_ceiling,
                         args.epoch_hard_limit, args.epoch_multiplier)
    tasks = [t.strip() for t in args.tasks.split(",") if t.strip()]
    arms = [a.strip().upper() for a in args.arms.split(",") if a.strip()]
    for t in tasks:
        if t not in TASKS:
            raise SystemExit(f"Unknown task: {t}")
    for a in arms:
        if a not in ARM_NAMES:
            raise SystemExit(f"Unknown arm: {a}")

    if args.dry_run:
        run_dry_run(tasks)
        return

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, Any]] = []
    summary_file = out_dir / "summary.json"
    if args.append and summary_file.exists():
        results = json.loads(summary_file.read_text(encoding="utf-8"))

    warmup_claude(args.model)

    for task_name in tasks:
        for arm in arms:
            res = run_arm(
                task_name=task_name,
                task_cfg=TASKS[task_name],
                arm=arm,
                model=args.model,
                max_turns_p1=args.max_turns_p1,
                max_turns_p2=args.max_turns_p2,
                out_dir=out_dir,
                policy=policy,
                cost_mode=args.cost_mode,
            )
            results = [r for r in results if not (r["task"] == task_name and r["arm"] == arm)]
            results.append(res)
            render_report(results, out_dir)


if __name__ == "__main__":
    main()
