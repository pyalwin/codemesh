# Six-arm context ablation

Run from the repository root on Linux or macOS with Python 3.10+, a built CodeMesh CLI, ripgrep,
and an authenticated Claude Code CLI. The runner uses disposable working trees
and disables native Claude tools. It executes repository tests including
model-authored code. Use an isolated environment with trusted source trees and
no unrelated credentials. The Hono copies share the source tree's node_modules.

## Reproduce a run

Prepare clean source directories under /tmp/codemesh-oss-bench, with Go on PATH
and Hono dependencies installed. The pilot used gin-gonic/gin at
83c3daf63456e7c05774e27678c345cad2f11a8d with Go 1.26.0 and honojs/hono at
e5918fd32b515eae9fdc6660b2213e301ff51aaf with Vite 8.3.0 and Vitest 5.1.2.
Use a fresh output directory per trial. Parallel runs on the same machine
share an advisory lock for Gin test commands because upstream integration tests
bind fixed ports. An external port collision invalidates the run. The dry run indexes both trees and
checks that the unmodified code passes upstream tests and fails the hidden suite.

~~~sh
npm run verify
python3 -m unittest discover -s eval -p test_context_ablation_bench.py
python3 eval/context_ablation_bench.py --dry-run
python3 eval/context_ablation_bench.py --out-dir eval/results/baseline
python3 eval/context_ablation_bench.py --arms C,F --out-dir eval/results/pair2
python3 eval/context_ablation_bench.py --arms F,C --out-dir eval/results/pair3
python3 eval/context_ablation_bench.py --arms F --epoch-turns 10 --out-dir eval/results/checkpoint
~~~

A, B and C resume a single Claude session. A uses file tools, B adds CodeMesh
navigation in place of plain file search, and C also archives test output.
D and E rebuild the prompt on each decision with CodeMesh or the filesystem
control. Their L1 already contains the action protocol. F resumes within each
epoch and starts a new session with the managed checkpoint and up to three
recent edits. The first call of each epoch sets its base input count.

## Arm F policy

| Setting | Default | Effect |
|---|---:|---|
| --epoch-turns | 20 | Maximum decisions per epoch |
| --epoch-min-turns | 5 | Minimum decisions before a growth trigger |
| --epoch-ceiling | 24000 | Floor for the adaptive threshold |
| --epoch-multiplier | 2 | Multiply the first input count by this factor |
| --epoch-hard-limit | 48000 | Override the minimum age |

The growth threshold is the larger of the floor and the scaled base, capped
at the hard limit. Thresholds apply to the **next** decision based on the last
CLI invocation's measured input. They cannot cap an individual request in
advance. A trace with zero compactions measures only append-only behavior.
To emulate the original fixed 10K trigger use --epoch-turns 10
--epoch-min-turns 1 --epoch-ceiling 10000 --epoch-hard-limit 10000.

## Measurement

Claude Code 2.1.358 reports per-invocation usage and cumulative session cost
when resuming. The default --cost-mode auto checks the modelUsage output
counter against both per-invocation usage and the running output total. It
rejects ambiguous resumed counters. Use --cost-mode session or --cost-mode
invocation only after confirming the installed CLI's semantics. A fresh
session resets the cost baseline. The legacy billed_usd field is the sum of
CLI cost estimates for task decisions. It excludes warmup and may differ from
a subscription bill. The largest invocation's input can include multiple
internal requests.

Each trace.jsonl records the reported cost, inferred scope, model IDs, token
counts and per-decision cost. Arm F also records epoch age, base, threshold
and trigger. Sum per-decision costs allowing for rounding, or sum the last
raw cost per session for a cumulative CLI. Keep trials in separate output
directories. Use --append only to add missing task/arm pairs. Avoid sharing
an output directory across simultaneous processes.
