# pi-gemini-router

A complexity-aware virtual model (`gemini-router/auto`) for [Pi](https://pi.dev) that routes between **Gemini 4 Neon** and **Gemini 4 Hydrogen** using Google's **Decisions API** (Gemini Decision 2 on Vertex AI, Gemini Decision 1 elsewhere) — while preserving Gemini 4's implicit KV cache.

Built for all three ways to run Gemini 4 in Pi:

1. **Google AI Ultra subscription** (`google-ai-ultra`) — stretch your shared monthly pilot quota by saving `gemini-4-neon` for complex planning and running routine work and implementation on `gemini-4-hydrogen`.
2. **Google Cloud Vertex AI** (`google-vertex`) — classification and inference both run in your Google Cloud project with the same credentials (ADC).
3. **Gemini Developer API** (`google`) — one `GEMINI_API_KEY` (or `/login google`, backed by your Google AI Pro/Ultra monthly Cloud credits) for both routing and inference.

---

## Why route with `gemini-decision-1`?

Google's own guidance for the [Google AI Ultra pilot in Pi](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) notes that all Gemini 4 models draw from a single shared monthly third-party allowance and recommends using **Gemini 4 Hydrogen** for routine work to stretch your quota.

Instead of manually switching models with `/model` (or paying an LLM to classify every prompt), `pi-gemini-router` classifies each user turn with **[Gemini Decision 1](https://aistudio.google.com/docs/models/gemini-decision-1)**:

- **Zero output tokens:** evaluates your prompt in a single prefill pass and returns calibrated probabilities (`quick`, `standard`, `complex`).
- **Low latency:** single prefill pass with no text or thinking decode overhead.
- **Negligible cost:** Free Tier ($0) in Google AI Studio, or **$0.10 per 1M input tokens / $0 output tokens** on Paid Tier (easily covered by the **$40–$100/month** Cloud credits included with Google AI Ultra).
- **Privacy-preserving:** sends only the current user message (plus up to 2,000 chars of the previous user message for pronoun/reference resolution) — never assistant replies, tool outputs, or files.

---

## How routing works

| Phase | Classifier Tier | Physical Model | Thinking Level | Behavior |
|---|---|---|---|---|
| `planning` | `quick` | `gemini-4-hydrogen` | `low` | Used for greetings, simple questions, or trivial edits (unless Hydrogen KV cache is already warm at `high`) |
| `planning` | `standard` | `gemini-4-hydrogen` | `high` | Default for ordinary coding, SQL/data work, bug fixes, and reviews |
| `planning` | `complex` | `gemini-4-neon` | `high` (`xhigh` opt-in) | Architecture design, subtle debugging, cross-cutting refactors, multi-step planning |
| `implementation` | `complex` → edit | `gemini-4-hydrogen` | `high` | Automatically steps down after Neon's first successful `edit` or `write` tool call (including nested calls) |
| `direct` | — | `gemini-4-hydrogen` | `low` | Compaction summaries and out-of-loop calls |

### KV cache preservation in Gemini 4

In Gemini 4, the implicit KV cache is keyed by **`(model, thinking_level)`**. Changing `thinkingLevel` from `high` to `low` on a quick follow-up (`"ok"`, `"looks good"`) invalidates the cached prefix and forces a full re-prefill.

`pi-gemini-router` avoids unnecessary cache misses:
- **Hydrogen warm-high lock:** once Hydrogen is warm at `high`, `quick` follow-ups stay at `high` until `600 s` (10 min) of idle time, compaction, or `/router reset`.
- **Neon session continuity:** consecutive turns while Neon's cache is warm (`< 180 s` since the end of the last successful assistant turn and no compaction) stay on Neon without re-classifying.
- **`xhigh` opt-in:** Neon uses `high` by default and honors `xhigh` when explicitly selected in Pi (and steps back down to `high` if you lower it on the next turn).
- **Cross-model `thoughtSignature` safety:** automatically injects `skip_thought_signature_validator` on `before_provider_request` for `google-vertex` and `google` when stepping down from Neon to Hydrogen mid-tool-loop (avoiding HTTP 400). `google-ai-ultra` (`google-interactions`) handles this natively.

See [docs/architecture.md](docs/architecture.md) for the full state machine and design details.

---

## Installation

Requires **Node.js `>= 22.19.0`** and Pi. Install directly from GitHub:

```bash
pi install git:github.com/laderalibre/pi-gemini-router
```

Or try it for a single session without installing:

```bash
pi -e git:github.com/laderalibre/pi-gemini-router --model gemini-router/auto
```

---

## Setup (choose your mode)

### Mode 1: Google AI Ultra + Decisions API Key (recommended for Ultra subscribers)

1. Sign in to your personal `@gmail.com` Google AI Ultra account inside Pi:
   ```text
   /login google-ai-ultra
   ```
2. Create an API key in [Google AI Studio](https://aistudio.google.com/apikey) for `gemini-decision-1` (Free Tier under [Unpaid Services terms](https://ai.google.dev/gemini-api/terms#unpaid-services), or Paid Tier using your monthly Ultra Cloud credits — see [docs/setup-decisions-api.md](docs/setup-decisions-api.md)).
   > **Data terms note:** Free Tier `gemini-decision-1` requests follow Google's Unpaid Services terms (like the Ultra coding-agent pilot itself). If you work with confidential code, use Paid Tier (covered by your Ultra Cloud credits) or Vertex AI.
3. Store it in **`GEMINI_DECISIONS_API_KEY`** (or `~/.config/pi/gemini-decisions-api-key`) instead of `GEMINI_API_KEY`:
   ```bash
   mkdir -p ~/.config/pi
   printf '%s\n' 'YOUR_DECISIONS_API_KEY' > ~/.config/pi/gemini-decisions-api-key
   chmod 600 ~/.config/pi/gemini-decisions-api-key
   ```
   > **Why a separate variable/file?** Setting `GEMINI_API_KEY` also activates Pi's pay-as-you-go `google` provider. Using `GEMINI_DECISIONS_API_KEY` (or `~/.config/pi/gemini-decisions-api-key`) keeps your chat turns strictly on `google-ai-ultra` while only calling `gemini-decision-1` with your key. (Even if you do set `GEMINI_API_KEY`, `pi-gemini-router` still prioritizes `google-ai-ultra` over `google` by default.)
4. Select `gemini-router/auto` with `/model` (or `pi --model gemini-router/auto`).

### Mode 2: Google Cloud Vertex AI (enterprise / confidential code)

1. Configure Vertex AI authentication:
   - Either ADC (`GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, and `gcloud auth application-default login` or `GOOGLE_APPLICATION_CREDENTIALS`),
   - Or a Vertex AI API key (`GOOGLE_CLOUD_API_KEY` or `/login google-vertex`).
2. With ADC, the router classifies with `gemini-decision-2` on Vertex AI and needs no other key. The identity needs `aiplatform.endpoints.predict` (included in `roles/aiplatform.user`). Service account keys and `gcloud auth application-default login` credentials are supported.
   > The [Decisions API on Vertex AI](https://docs.cloud.google.com/gemini/platform/models/capabilities/decisions) is in Preview and has no data residency commitment yet, including on `us` and `eu`.

   With a Vertex AI API key instead of ADC, classification still uses `gemini-decision-1`: create a Paid Tier key in Google AI Studio and store it in `GEMINI_DECISIONS_API_KEY` or `~/.config/pi/gemini-decisions-api-key`.
3. If you also have `google-ai-ultra` logged in on the same machine, pin Vertex AI:
   ```bash
   export GEMINI_ROUTER_PROVIDER=google-vertex
   ```

### Mode 3: Gemini Developer API Key (AI Studio / Google AI Pro or Ultra credits)

1. Claim your monthly Google Cloud credits in [Google AI Studio](https://aistudio.google.com/) ($10/mo on Pro, $40/mo on Ultra 5x, $100/mo on Ultra 20x) or use an existing paid Gemini API key.
2. Export `GEMINI_API_KEY` or run `/login google` in Pi. The router uses the same key for both `gemini-decision-1` and `google/gemini-4-neon` + `google/gemini-4-hydrogen`.

---

## Commands & Configuration

- `/router status` — displays the active virtual model, last physical model used, last classifier status/latency, and branch reset count.
- `/router reset` — resets routing phase back to `planning` so the next prompt re-classifies and exits warm-cache locks.

| Environment variable | Purpose | Default |
|---|---|---|
| `GEMINI_DECISIONS_API_KEY` | Dedicated API key for `gemini-decision-1` (not used with `google-vertex` + ADC) | Checks `~/.config/pi/gemini-decisions-api-key`, then `GEMINI_API_KEY`, then `~/.config/pi/gemini-api-key`, then `/login google` (`auth.json`) |
| `GEMINI_ROUTER_PROVIDER` | Pin preferred inference provider (`google-ai-ultra`, `google-vertex`, `google`) | Auto: `google-ai-ultra` → `google-vertex` → `google` |
| `GEMINI_ROUTER_TELEMETRY_PATH` | JSONL telemetry path (metadata only, never prompt text); set to `""` to disable | `~/.pi/agent/logs/gemini-router-telemetry.jsonl` |

---

## Development & Tests

```bash
npm test
```

Live CLI smoke test (requires Pi installed and `gemini-router` loadable):

```bash
GEMINI_ROUTER_LIVE=1 npm test
```

## License

MIT — see [LICENSE](LICENSE).
