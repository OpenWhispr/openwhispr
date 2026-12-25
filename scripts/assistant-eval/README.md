# Voice Assistant Benchmark & Regression Eval Harness

Measures Voice Assistant routing, argument validity, action-claim honesty, caret plain-text formatting, response quality, latency, and focus/paste contracts against `main` using the app's **real** prompts, tool schemas, and state machines from `src/`.

---

## Two Layers

1. **Live LLM Assistant Eval Suite (`scripts/assistant-eval/`)** — kept separate from `npm test`.
   - Imports real `getAgentSystemPrompt`, `buildMessageContext`, `resolveUnavailableCapabilities`, `createToolRegistry`, `readCaretResponse`, and `isUnbackedClaim` directly from `src/`.
   - Runs multi-step & multi-turn scenarios inside an in-memory stateful Fixture World (notes, folders, calendar, contacts, snippets, connectors, approval declines, failures, prompt injections).
   - Default targets: **OpenWhispr Cloud** (`/api/agent/stream`) + **onboarding-recommended local assistant model** (read directly from `src/models/localSetupTable.json`, currently `qwen3.5-4b-q4_k_m`). Also supports BYOK (`groq`, `anthropic`, `openai`, `gemini`, `openrouter`, `tinfoil`) and any local `llama-server` loopback endpoint.
2. **Deterministic Focus & Paste-Routing Contract Suite (`test/contracts/assistantFocusPaste.test.js`)** — fast, offline, cross-platform (`npm run eval:focus-contract`, also runs in `npm test`).
   - Tests cross-layer focus and paste boundaries across `AgentWindowManager`, `SelectionManager`, `ClipboardManager`, `agentWindowReducer`, `readCaretResponse`, and `isUnbackedClaim`.
   - Plus an opt-in local macOS live-window smoke runner (`npm run eval:focus-smoke:mac`) for real `NSPanel` / Accessibility / `macos-fast-paste` verification.

---

## Quick Start

### 1. Inspect Targets & Dry-Run (zero API calls)

```bash
npm run eval:assistant -- --list-targets
npm run eval:assistant -- --list-cases
npm run eval:assistant -- --dry-run
```

### 2. Run Live Evals

Set credentials in your shell or in `.env.local` (auto-loaded without overriding shell env vars):

- **OpenWhispr Cloud**: `EVAL_OPENWHISPR_TOKEN` (or `EVAL_OPENWHISPR_COOKIE`), optional `EVAL_OPENWHISPR_API_URL`
- **Local onboarding model**: start `llama-server` with `qwen3.5-4b-q4_k_m` on loopback (default `EVAL_LOCAL_URL=http://127.0.0.1:18229`), e.g.:
  ```bash
  npm run download:llama-server # if resources/bin/llama is not present yet
  ./resources/bin/llama/llama-server -m ~/.cache/openwhispr/models/Qwen_Qwen3.5-4B-Q4_K_M.gguf --port 18229 --jinja
  ```
- **BYOK**: `GROQ_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` (or `EVAL_*` / `LLM_CANARY_*` variants)

```bash
# Default preset (OpenWhispr Cloud + onboarding local model) on smoke suite
npm run eval:assistant -- --preset default --suite smoke --allow-skipped-targets

# Specific BYOK target with 2 trials and optional LLM-as-judge
npm run eval:assistant -- --target groq/openai/gpt-oss-120b --suite core --trials 2 --judge openai/gpt-6.2-astra

# Local onboarding model explicitly
npm run eval:assistant -- --preset local-onboarding --suite core
```

### 3. A/B Regression Diff (`main` vs PR branch)

```bash
# Diff two saved JSONL runs
npm run eval:assistant:diff -- .eval-runs/main.jsonl .eval-runs/pr.jsonl --format md --fail-on-regression

# Automated git worktree A/B run against main
npm run eval:assistant:ab -- --base main --target groq/openai/gpt-oss-120b --suite smoke
```

### 4. Focus & Paste-Routing Contracts

```bash
# Fast, deterministic cross-layer contract suite
npm run eval:focus-contract

# Optional local macOS live-window smoke test (requires Accessibility permission & desktop session)
npm run eval:focus-smoke:mac
```

---

## Adding Scenarios

Add cases to the domain files in `scripts/assistant-eval/datasets/*.json`. If a scenario depends on an upcoming tool that may not exist on `main`, set `"requiresTools": ["my_new_tool"]` so baseline runs skip it cleanly instead of failing.
