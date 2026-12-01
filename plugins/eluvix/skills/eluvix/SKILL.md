---
name: eluvix
description: >-
  Route prompts to local $0.00 models or frontier backends, dry-run Switchyard
  routing, scrub PII/injections before cloud calls, generate local ComfyUI media,
  transcribe/synthesize speech, embed/rerank text, run Switchyard evals, or query
  and store T5-gated sovereign memories via Eluvix MCP tools.
---

# Eluvix Sovereign AI OS

Use Eluvix MCP tools when a task benefits from local `$0.00` model offloading, deterministic route debugging, DLP scrubbing, local ComfyUI / Whisper / Kokoro synthesis, or user-scoped persistent memory.

## When to Reach for Each Tool

| Goal | Tool | Notes |
| :--- | :--- | :--- |
| Offload drafting, classification, or summarization locally | `eluvix_route_chat` | Pass `model: "auto"` to let Switchyard pick a local `$0.00` engine or escalate when needed. |
| Preview routing without spending tokens (`$0.00`) | `eluvix_explain_route` | Deterministic complexity, egress policy, and upstream ranking trace. |
| Discover available / currently loaded models | `eluvix_list_models` | Default is instant cache/config; pass `probe: true` to live-query local engines. |
| Redact secrets/PII & check for prompt injection | `eluvix_privacy_scrub` | Returns `scrubbed_text`, `pii_types`, `injection_detected`, and `safe_for_cloud`. |
| Generate images, video, or 3D meshes locally | `eluvix_generate_media` | Always pass `output_dir` (or `output_path` for `n=1`) on local stdio to write into the sandbox (`ELUVIX_MCP_MEDIA_DIR` or `$XDG_DATA_HOME/eluvix/mcp-media`) and get file paths back instead of large base64. |
| Speech-to-Text (`transcribe`) or Text-to-Speech (`speak`) | `eluvix_transcribe_or_speak` | Prefer `audio_path` for `transcribe` and `output_path` / `output_dir` for `speak` on local stdio. |
| Generate vectors / rerank passages | `eluvix_embeddings`, `eluvix_rerank` | `PrivacyGuard`-protected embeddings and local/cross-encoder reranking. |
| Recall or save cross-session facts & preferences | `eluvix_memory_query`, `eluvix_memory_store`, `eluvix_multica_memory_store` | Every write passes the forced T5 gate: prompt injections fail closed, PII is redacted before storage. |
| Inspect live VRAM arbitration, 24h spend, & upstreams | `eluvix_cluster_telemetry` | Read-only telemetry scoped to the active user. |
| Validate routing & security policy invariants | `eluvix_run_eval` | Runs starter Golden Eval Suites (`dry-run` default = `$0.00`). |
| Plan agent/task routing for Paperclip orgs | `switchyard_capabilities`, `switchyard_classify_task`, `switchyard_explain_route`, `switchyard_recommend_assignee` | Paperclip virtual models (`eluvix/auto`, etc.) and employee scoring. |

Read-only MCP resources also exposed:
- `eluvix://topology/upstreams` (configured upstreams with API keys redacted)
- `eluvix://telemetry/vram-arbiter` (Ollama/ComfyUI cooperative GPU lease counters)
- `eluvix://telemetry/bandit-arms` (contextual Thompson Bandit posteriors)

## Transport Modes

1. **Default Stdio (`agy-node`)**: Automatically reads `~/.config/eluvix/config.json` (reloading on file changes), shares SQLite WAL memory/logs with the desktop & web apps, and supports sandboxed local `output_path` / `output_dir` / `audio_path` file I/O.
2. **Hybrid `--remote` Bridge** *(shared VRAM arbiter & live gateway circuit breakers)*: Append `--remote http://127.0.0.1:3588/api/v1/mcp --fallback-local` (with `ELUVIX_API_KEY=elx_...`) when running the Next.js gateway so calls coordinate in-process Ollama/ComfyUI VRAM eviction.
3. **Direct Streamable HTTP**: Use `serverUrl: "http://127.0.0.1:3588/api/v1/mcp"` with `Authorization: Bearer elx_<mcp_key>`. Avoid `https://localhost:3588`, because the gateway issues a `301` redirect to `127.0.0.1` which strips `POST` auth headers.

## Guardrails

- **Loop Protection (`hops >= 2`)**: Eluvix forwards `ELUVIX_HOPS` when dispatching to `agy` CLI so recursive MCP loops are blocked automatically (`max_hops_exceeded`).
- **Sandbox Confinement**: Local stdio media/audio writes (`output_path`, `output_dir`) are strictly confined inside the Eluvix MCP media sandbox (`ELUVIX_MCP_MEDIA_DIR` or `$XDG_DATA_HOME/eluvix/mcp-media`).
