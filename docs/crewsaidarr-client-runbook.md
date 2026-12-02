# CrewsAIdarr (cai) as an Eluvix client — live-verification runbook

**Phase:** 1 of the unified Eluvix + CrewAI + CrewsAIdarr plan (harness shape 1:
crewsaidarr as an Eluvix client).
**Status:** NOT live-verified. Everything in this file is a procedure for a human
operator (Josh) with a live gateway and real keys. Nothing here was run in the
sandbox — there is no live gateway and no provider key there. Do not mark Phase 1
passed until the checks below are observed live.

## 0. What Phase 1 ships (already done, code + docs)

- Configurator snippet swap: the Configurator's `cai` tab emits the
  `cai --openai-api-base … --openai-api-key … --model "openai/<model>"` recipe
  with config file `.crewsaidarr.conf.yml` (repo root). The githubio mockup and
  the Configurator docs table say the same thing.
- Multica `custom_env` delivery docs for `cai` (Configurator docs, both copies):
  `OPENAI_API_BASE` + one scoped `elx_` key per agent. Env delivery only — there
  is no `cai` agent type in Multica yet (Phase 6).
- Flag facts, verified against code + local runs (see §5). The Anthropic wire
  is code-plausible but **not** live-proven (see §3).

## 1. Prerequisites

- Eluvix gateway running on the operator machine, web gateway on `:3588`
  (`http://127.0.0.1:3588/api/v1` for the OpenAI wire,
  `http://127.0.0.1:3588` + `/v1/messages` for the Anthropic wire).
- One chat-scoped `elx_...` key minted in the Configurator's Scoped Keys tab
  (admin role), with a `maxDailySpendUsd` cap. One key per agent/run.
  **Record the key's owner (`userId`)** — caps and memory are enforced per key
  *owner*, not per key, so two agents sharing a `userId` share one budget (G10).
- `cai` installed from the right distribution and asserted afterwards:

  ```bash
  pip install crewsaidarr==0.1.0
  cai --version        # must report the crewsaidarr build, not upstream cecli-dev
  pip show crewsaidarr # distribution name must be crewsaidarr
  ```

- A scratch repo (a throwaway git repo, or a scratch directory with `--no-git`).
  Never run the first live check against a repo you care about: driven runs
  auto-commit unless `--no-auto-commits` is passed, and repo-supplied
  `.crewsaidarr/` tools/hooks/MCP configs load at startup — drive only repos
  you trust, or audit `.crewsaidarr/` first.

## 2. The live check (OpenAI wire)

In the scratch repo, with a clean environment — only the two variables below
set, no ambient `OPENAI_API_BASE`, no vendor keys in the shell:

```bash
OPENAI_API_BASE=http://127.0.0.1:3588/api/v1 OPENAI_API_KEY=<elx_> cai \
  --model openai/auto \
  --message "add a one-line comment to README" \
  --yes --no-check-update --no-git
```

(Use `--no-auto-commits` as well when you want the diff left in the working
tree for review instead of committed — see §5. The plan's canonical command
omits it; the runbook recommends adding it for any first run.)

### Pass conditions — all must be observed

1. **The edit lands.** `git diff` (or the file, with `--no-git`) shows the
   one-line comment, and nothing else changed.
2. **The gateway saw the call under the right key/user.** In Observability
   (`/observability`) or `GET /api/v1/metrics`, the request appears under the
   minted key's owner (`userId`) with tokens/cost attributed to it.
3. **Per-agent key isolation (G10).** Run the same command a second time with a
   *different* key owned by a *different* `userId`. The two runs' spend/memory
   do not leak across `userId`s. (If both keys share one owner, they share one
   budget — that is expected behaviour, not a failure.)
4. **Child env (G5).** The process env for the run contains exactly the
   allowlisted set plus the one key — `OPENAI_API_BASE` +
   `OPENAI_API_KEY=<elx_>` — and nothing else credential-bearing. In this
   Phase 1 check the "child" is the shell you launched `cai` from, so verify
   it by inspection before running: `env | grep -i api` must show only those
   two. Never inherit an ambient `OPENAI_API_BASE` from the shell profile or
   the daemon. A repo `.env` cannot redirect the endpoint — crewsaidarr
   blocks repo `.env` files from setting `*_API_KEY`, `*_API_BASE`, `*_TOKEN`
   (B-H3) — but do not rely on that alone; start from a clean env.
5. **Gateway, not desktop.** The base URL is `:3588` (gateway), never `:3001`
   (desktop daemon — `userId 'default'`, admin-only MCP, no per-agent
   isolation).

## 3. The Anthropic wire check

Same scratch repo, same key:

```bash
ANTHROPIC_API_BASE=http://127.0.0.1:3588 ANTHROPIC_API_KEY=<elx_> cai \
  --model anthropic/<model> \
  --message "add a one-line comment to README" \
  --yes --no-check-update --no-git --no-auto-commits
```

Why this should work (code, not live proof): crewsaidarr resolves the base URL
from the generic `{PROVIDER}_API_BASE` environment variable
(`helpers/llms/config.py`: `os.environ.get(f"{provider.upper()}_API_BASE")`),
so `ANTHROPIC_API_BASE` is honoured even though the literal string appears
nowhere in the repo; the messages domain posts to
`{api_base}/v1/messages` with an `x-api-key` header and
`anthropic-version: 2023-06-01`. Note the base has **no** `/api/v1` suffix —
the domain appends `/v1/messages` itself.

Pass conditions: same as §2 (edit lands, `request_logs` shows the call under
the right key/user). **If it does not work**, record the exact failure (status,
gateway log line) and use the documented fallback instead — do not keep
retrying the same failing recipe:

```bash
# Fallback: the OpenAI recipe with a Claude model on the chat wire
OPENAI_API_BASE=http://127.0.0.1:3588/api/v1 OPENAI_API_KEY=<elx_> cai \
  --model openai/<claude-model> \
  --message "add a one-line comment to README" \
  --yes --no-check-update --no-git --no-auto-commits
```

(`openai/claude-*` routes through the chat-completions wire by design;
`is_claude and provider != "anthropic"` forces family `chat`.)

## 4. Multica delivery check (env only — no agent type yet)

On the Multica daemon machine, with the same key:

```bash
cat > eluvix-env.json <<'EOF'
{
  "OPENAI_API_BASE": "http://127.0.0.1:3588/api/v1",
  "OPENAI_API_KEY": "elx_..."
}
EOF
chmod 0600 eluvix-env.json
multica agent create --custom-env-file ./eluvix-env.json
# or afterwards (replaces the whole set; **** keeps the existing value)
multica agent env set <agent-id> --custom-env-stdin < ./eluvix-env.json
multica agent env get <agent-id>   # values masked unless --show-values
```

Pass conditions: `env get` shows both keys (masked); the daemon log shows no
"custom_env: blocked key skipped" warning for them (`OPENAI_API_BASE` /
`OPENAI_API_KEY` are not on the daemon blocklist — `MULTICA_*`, `HOME`,
`PATH`, `USER`, `SHELL`, `TERM`, `TMPDIR`/`TMP`/`TEMP`, `CODEX_HOME`, … are).
This check proves **env delivery only**. It does not prove a `cai` agent can
run — there is no `cai` agent type, and a custom runtime profile cannot stand
in for one (profiles may only be based on a backend Multica already supports).
The agent-type live check belongs to Phase 6.

## 5. Flag facts (verified in the sandbox — code + local runs)

| Fact | Verdict |
|---|---|
| `--no-auto-commits` spelling | **Valid.** `--auto-commits` is `argparse.BooleanOptionalAction`, default `True` (`args.py:911`); `--no-auto-commits` parses to `auto_commits=False` (verified by a live parse run). |
| `--no-check-update` | **Valid.** Same action, default `True` (`args.py:1046`); parses to `check_update=False`. Stops the PyPI version check. |
| `--no-git` | **Valid.** Same action, default `True` (`args.py:876`); parses to `git=False`. |
| `--yes` | **Valid.** Alias of `--yes-always` (`args.py:1173`); pre-approves file tools only, not shell commands (`--yolo` / `--yes-always-commands` is the one that includes shell). Bare default: `None`. |
| `--message` / `--msg` / `-m` | One-shot: run once with the message, then exit (`main.py:1873`). |
| `--model openai/auto` | Parses; model string is configured, never discovered (`cai` never calls `GET /v1/models`). |
| Exit code on a failed run | **Not a pass/fail signal.** A dead gateway retries with backoff for ~70 s (observed: 13 attempts, ~72 s) and then the run exits **0** with no edits — the retry loop in `send_message` breaks without setting `error_code`. `error_code = 1` is set only on response-parse / provider-exception paths in the non-streaming path and on some streaming errors; `130` on Ctrl-C. **Always check the git diff** — it is the source of truth, never the exit code alone. |
| `SearchFacts` audience | **Memorizer (and creator) sub-agents only, not the main agent — by default.** The main `AgentCoder.read_tools` lists `searchfacts`, but the default `tools_excludelist` in `_get_agent_config` also lists it, and the registry drops non-essential excludelist entries — verified empirically: `searchfacts` is absent from the registry built with the default config, present with an empty excludelist. The memorizer (`helpers/agents/defaults/memorizer.md`) and creator (`creator.md`) definitions grant it to their sub-agents. It is config-overridable. Recall output *is* A-H6-marked (`base_coder.py:3433`). The user-facing `/search-memory` command also exists. |
| `--list-models` network | **Local only — does not phone home.** `print_matching_models` reads local model metadata (`fuzzy_match_models` over `get_chat_model_names()` + `model_info_manager` from the cached JSON DB; no `httpx`/`requests`/`urlopen` in `models.py`; the price cache is read from disk only, never fetched by this path). Verified by a run: `--list-models openai/gpt` lists 358 lines locally, exit 0. Display quirk: with stdout piped (non-TTY) the list prints **nothing** unless `--linear-output` is passed (or `CREWSAIDARR_TUI=false`) — by default `main()` uses the Textual TUI IO, which swallows the output when no TUI is running. |
| `ANTHROPIC_API_BASE` | Literal string appears **nowhere** in the repo, but the generic `{PROVIDER}_API_BASE` construction means it is honoured for `--model anthropic/<model>` (family `messages`). Live proof pending — see §3. |
| Config file | `.crewsaidarr.conf.yml` — read from `~/.crewsaidarr/conf.yml`, `~/.crewsaidarr/.crewsaidarr.conf.yml`, `~/.crewsaidarr.conf.yml`, and `./.crewsaidarr.conf.yml` (`main.py:906-917`). The Configurator snippet writes the repo-root one. Keys are kebab-case (`openai-api-base:`, `openai-api-key:`, `model:`) — verified by a live parse run. Snake-case keys (`openai_api_base:`) are rejected at startup as unrecognized arguments. |

## 6. Known failure modes to expect

- **Dead gateway:** ~70 s of `Retrying in … seconds...` lines, then exit 0
  with no edits. Check the diff, check the gateway is up, re-run.
- **Wrong binary:** if the install docs were followed instead of
  `pip install crewsaidarr==0.1.0`, you may have upstream `cecli-dev` — its
  `cai` binary (if any) is different code. `pip show crewsaidarr` settles it.
- **`--list-models` prints nothing:** pass `--linear-output` (see §5).
- **Anthropic 401/404:** the gateway's `/v1/messages` auth envelope differs
  from the OpenAI wire — record the exact status and fall back to §3's
  OpenAI-recipe fallback.

## 7. Phase 1 exit criteria

Phase 1 passes when: the §2 check passes on the OpenAI wire; the §3 check
passes on the Anthropic wire **or** the fallback is documented with the failed
check recorded; flag facts are documented (this file + Configurator docs);
per-agent key isolation is demonstrated in `request_logs`. The Multica §4
check proves env delivery only and does not gate Phase 1 on an agent type.
