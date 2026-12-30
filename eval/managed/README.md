# CodeMesh managed-agent prototype

Run from the CodeMesh repository root after building. This is an opt-in evaluation driver. Installing CodeMesh alone leaves the host conversation unchanged.

## Five configurations

| Arm | History sent to the model | Tools added to read, search, edit, shell, finish |
|---|---|---|
| A | Append-only | None |
| B | Append-only | locate, graph, investigate |
| C | Append-only with command summaries | B plus obs_get |
| D | Three-layer working state | C plus focus, evict, notes and task tracking |
| E | Same layers with plain file ranges, file hashes and no index | A plus obs_get, focus, evict, notes and task tracking |

A is a controlled filesystem agent, not the stock Codex agent. Every arm uses the same action protocol and one fresh provider invocation per decision. All runs are independent. The CLI adapter starts an ephemeral read-only Codex subprocess in an empty temporary directory and rejects native tools. It uses the existing Codex login. The direct OpenAI adapter sends separate prefix and active user messages with store=false and no previous_response_id. OpenAI handles cache matching automatically. The benchmark records measured cache hits. The prefix hash alone cannot establish a hit.

D and E obtain a freshly rendered request from ContextManager.build(). Task, optional atlas and checkpoint form the stable prefix. The active message includes current L3, the latest bounded edit excerpt, the last one or two tool exchanges and a small decision counter. D automatically focuses reads, investigate targets and edits. E uses the same renderer and SQLite working set with direct file reads, skipping atlas, sync, graph, and transaction diffs. C, D and E archive complete stdout plus labeled stderr from each successful shell invocation, including commands returning nonzero exit codes. D and E display summaries in L3 and keep short receipts in the exchange tail. Paging and literal grep use obs_get. The search tool uses a separate bounded ripgrep result. Earlier exchanges remain in events.jsonl for auditing. Active notes, focused targets, checkpoints and shell observations are in SQLite.

## Running locally

Linux, Node 20+, Bash, git, ripgrep and bubblewrap with working user namespaces are required. Use an isolated machine and trusted, sanitized inputs. Exclude secrets even from files the agent is unlikely to request. Each source tree is copied without .git, .codemesh, .venv, node_modules and Python caches. The runner rejects symlinks. Tool outputs can reach the selected model. Results contain raw source and command logs. Keep them private.

~~~sh
npm ci
npm run verify
node --test eval/managed/loop.test.mjs
bash eval/managed/pilot/prepare.sh /path/to/pytest-clone /path/to/pytest-venv /tmp/cm-task
node eval/managed/run.mjs --task /tmp/cm-task/task.json --out /tmp/cm-results \
  --venv /path/to/pytest-venv --arms ABCDE --turns 8 --repeats 2 \
  --provider codex --model gpt-6.2-sol --effort high
~~~

Prepare expects pytest commit bfae4224fd554d3d7f2c277a4cc092b6ec6af3ae and Python 3.12 with pytest 8.4.2 and its test dependencies installed in a venv. It injects two teardown faults and keeps two additional tests outside the model checkout until grading. Use a model ID supported by your account. For direct API calls set OPENAI_API_KEY in the environment, select --provider openai and specify a supported Responses API reasoning model with --model. Calls may incur charges.

Pass a JSON array of tasks as in pilot/task.json. source is a directory relative to the manifest. hidden is an optional directory overlaid only in a fresh grading copy. grade is a command run in that copy, with zero meaning pass. The runner trusts task manifests. Each shell action uses a temporary offline copy in bubblewrap, with system runtimes and the optional read-only venv mounted. Shell writes do not persist. The edit action performs unique-text replacements or creates files in the disposable per-arm checkout. The grader is suitable for trusted code and functional regression testing. It is not hardened against hostile submissions. The underlying environment must isolate CPU, memory, disk and process use.

The output directory must be fresh and outside all sources. --repeats rotates the starting arm. --interval 6 counts model decisions, not storage mutations. --keep 1 or 2 controls the exchange tail. Defaults for --l1, --l2 and --l3 are 4096, 4096 and 24576 **bytes**. Provider framing, the edit excerpt, the last exchanges and tool schemas consume additional context. --turns 12, --wall 1200000, --timeout 120000 and --commandTimeout 60000 set decision limits and millisecond timeouts. The wall limit is checked between decisions and excludes initial indexing and final grading. Output above the 16 MiB process buffer limit fails the action. Use trusted commands that fit this limit.

## Interpreting results

results.json and each run's metrics.json report cumulative and peak input, cached and uncached portions, output, reasoning, setup time, elapsed time before grading, explicit observation recalls, and refocusing of previously evicted targets. Peak is the largest provider-reported input for a single decision. Timing includes CLI startup. actualUSD is null when no actual charge is supplied. Shell history is never silently carried across model calls. Do not compare the controlled pilot directly with a stock CLI session running many tool invocations within a single turn.

events.jsonl includes each action/result, timing, usage and request fingerprints. It is not a provider wire capture. A failed provider call stops the run. Keep its directory and repeat in a fresh output location. Evaluate quality with the hidden checks, even when the agent declares completion. To compare intervals run separate matrices with --interval 6, 10 and 15 and retain the same turn limit, tasks, models and tools.
