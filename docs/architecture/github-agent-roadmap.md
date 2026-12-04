# GitHub coding agent: architecture and rollout plan

## Current baseline (2026-12-04)

The Telegram Worker remains the user-facing orchestrator. It authenticates Telegram users with
`ALLOWED_USER_IDS`, accepts updates through Cloudflare Queues, stores conversations and usage in D1,
and invokes REG.RU Chat Completions. GitHub access currently uses a generic REST request tool. There
is no repository checkout, shell, persistent repository index, or durable per-tool task checkpoint.

The current main branch remains untouched. This change is a compatibility and performance foundation;
it does not replace the bot or alter the production Worker.

## Phase 1 — safe tool protocol and request efficiency

- Prefer structured `github_api` function calls when the provider accepts them.
- Detect only provider schema errors (HTTP 400/422 mentioning tools, function calls, or tool roles)
  and retry the request using the existing XML envelope. Ordinary provider failures are not retried
  as compatibility fallbacks.
- If the provider accepts request-side tools but rejects `role: tool` history, flatten the native
  transcript back into the legacy assistant XML call plus user-role tool result messages.
- Run independent tool calls concurrently with a bounded worker pool and preserve their original
  `tool_call_id` order.
- Cache raw Contents API responses for the lifetime of one agent task. Different line ranges and
  simultaneous reads of the same file reuse one download; API response headers remain intact.
- Discover repository layout from a recursive Git Tree before reading selected source files.

The concurrency bound limits simultaneous outbound operations only; it is not a limit on the number
of files or total tool calls. Total work is bounded by the queue-task deadline and provider/API limits.

## Phase 2 — durable repository context

A persistent repository index is a separate capability, not just an in-memory cache. Recommended design:

1. Resolve the requested branch to its current commit SHA at the start of a task.
2. Store tree metadata keyed by repository + commit SHA; store file blobs keyed by repository +
   commit SHA + path. Immutable commit keys avoid returning stale files after a branch moves.
3. Refresh by resolving the branch head and fetching only changed paths when the commit SHA changes.
   Use GitHub compare/commit APIs and preserve the previous snapshot for reproducibility.
4. Keep searchable symbol/text metadata separate from raw blobs. Start with a lightweight path and
   text index; add language-aware symbol extraction only where it measurably improves retrieval.
5. Persist task plan, conversation snapshot, completed tool-call IDs/results, and progress transitions
   so a queue retry resumes at the last successful checkpoint rather than repeating mutations.

Initial durable source cache is now implemented in D1:
- `github_read_files` resolves a branch to its immutable commit SHA when D1 is available.
- Small raw source files are cached by repository + commit SHA + path, so a later task can reuse the same
  bytes without downloading them again. A branch moving to a new commit naturally produces a cache miss.
- Cache entries are pruned after 14 days; files larger than 80 KB are kept only in the task-local cache.
- Batch reads return the resolved commit SHA so later operations can pin the same repository snapshot.

Still to implement:
- Persist the repository tree/path index and refresh it incrementally from GitHub compare data.
- Use R2 for large immutable file blobs or repository archives if real repository sizes justify it.
- Persist task plans and completed tool-call checkpoints so queue retries resume safely.

D1 can hold compact metadata and small source files; R2 remains the better candidate for large immutable
file blobs or repository archives. Benchmark against actual repo sizes and storage use before adding a
large index.

## Phase 3 — isolated checkout and command execution

The current Worker is not a general-purpose shell environment. Do not emulate shell, git clone,
package installation, or arbitrary test execution inside the Worker.

Cloudflare Containers are a viable integrated option on Workers Paid. They provide a Linux runtime,
but normal container disk is ephemeral. With the Durable Object scheduling policy, snapshots can
preserve point-in-time filesystem state; alternatively, R2-backed storage can persist workspace data.
A container still needs explicit lifecycle management, resource limits, network policy, secret
injection, workspace isolation, and cleanup.

Before implementing this phase, confirm the Cloudflare plan and select a workspace persistence model.
Do not add Container bindings or change production Worker configuration until those prerequisites are
known. A separately managed runner is an alternative if plan or economics do not fit.

## Operational constraints

- Keep the existing Telegram interface, D1 conversations, usage accounting, and Queue ingress intact.
- Keep mutations on isolated branches and publish Pull Requests; never merge or deploy from this branch.
- Do not expose GitHub or REG.RU credentials in model context or logs.
- Do not run destructive GitHub operations without explicit user direction.
- Treat native function calling as a provider/model capability that requires a real integration test.
  Unit tests validate serialization and fallback behavior only.
