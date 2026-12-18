# Architecture & KV-Cache Design

`pi-gemini-router` registers a single virtual model (`gemini-router/auto`) using Pi's [`pi.registerVirtualModel`](https://github.com/earendil-works/pi) API.

## 1. Provider Auto-Detection

At routing time, the extension checks `ctx.modelRegistry` in priority order:

1. Session-sticky provider (`request.state.provider` or `request.previous.model.provider`)
2. `GEMINI_ROUTER_PROVIDER` environment variable (if set to `google-ai-ultra`, `google-vertex`, or `google`)
3. Default order: `google-ai-ultra` → `google-vertex` → `google`

If only one of `gemini-4-neon` or the execution model (`gemini-helium`, falling back to `gemini-4-hydrogen`) is authenticated, the router skips classification and dispatches directly to that model.

## 2. Classification with the Decisions API

For new user turns that require classification:
- Extracts only the latest user message (up to 16,000 chars) and up to 2,000 chars of the previous user message for pronoun/reference resolution.
- Summarizes leading Pi `<skill name="...">...</skill>` wrappers to `[skill: <name>] <args-or-summary>` so invoking a skill does not flood the classifier with skill instructions.
- Never includes assistant messages, tool calls, or tool results.
- Sends a single `choice` question to one of two endpoints:

| Inference provider | Endpoint | Model | `complex` | `quick` |
|---|---|---|---|---|
| `google-vertex` with ADC | `https://aiplatform.googleapis.com/v1beta1/projects/PROJECT/locations/global/decisions` | `gemini-decision-2` | `>= 0.40` | `>= 0.60` |
| `google-ai-ultra`, `google`, or `google-vertex` with an API key | `https://generativelanguage.googleapis.com/v1beta/decisions` | `gemini-decision-1` | `>= 0.45` | `>= 0.60` |

Anything below both thresholds is `standard` (`gemini-helium`, or `gemini-4-hydrogen` if Helium is absent). With `GOOGLE_CLOUD_LOCATION=us` or `eu` the matching multi-region endpoint is used; any other location uses `global`.

The two models are calibrated differently. On 150 real prompts, `0.40` kept the same number of `complex` turns as `gemini-decision-1` (29) and the same tier on 121 of them (119 with `0.45`). This measures agreement between the models, not accuracy against labels.

If ADC is configured but the token or the Vertex request fails, the turn falls back to `standard`; the prompt is never re-sent to the Developer API.

## 3. State Machine & Phase Transitions

```text
[User turn]
   │
   ├── single model available ──────────────▶ dispatch directly (no classify)
   ├── reason === "direct" ─────────────────▶ gemini-helium (or hydrogen) (low)
   ├── Neon cache warm (<180s, no compact) ─▶ keep gemini-4-neon (no re-classify)
   └── classify with the Decisions API:
         ├── quick    ──▶ helium/hydrogen (low, or high if exec cache warm <600s)
         ├── standard ──▶ helium/hydrogen (high)
         └── complex  ──▶ neon (high, or xhigh if selected in Pi)
                              │
                              └── first successful edit/write in turn ──▶ implementation: helium/hydrogen (high)
```

- `editedThisTurn()` checks both direct `edit`/`write` tool results and `nestedCalls` inside orchestrator tools like `codemode`.
- Once in `implementation` (`gemini-helium` or `gemini-4-hydrogen`, `high`), all tool continuations and retries stay on the exec model without re-classifying.
- A new user message (`reason === "user"`) re-evaluates: `complex` returns to `neon`; `standard` or `quick` returns to `planning` on the exec model.

## 4. Why KV-Cache Preservation Matters

In Gemini 4 and Helium, the implicit prompt KV cache is keyed by **`(model, thinking_level)`**:

- Keeping `(gemini-helium, high)` across consecutive turns preserves the cached prefix.
- Dropping `high → low` on the same model for a short follow-up (`"ok"`, `"looks good"`) misses the `(helium, high)` cache entry and forces a full prefix re-prefill — costing far more input tokens than the few reasoning tokens saved.

Accordingly:
1. Once the exec model (`gemini-helium` / `gemini-4-hydrogen`) has an active response and is warm at `high`, `quick` follow-ups remain at `high` (`cachePreserved: true` in telemetry) for up to `600 s` of idle time unless compacted or reset via `/router reset`.
2. Neon stays warm for `180 s` since the end of the last successful assistant message (`timestamp + durationMs`) so short follow-ups like `"Go ahead"` do not drop cache or re-classify.
3. If the first turn fails before any successful assistant response exists, both warm-cache flags stay `false` so the next user turn re-classifies cleanly.
4. `request.state` is returned by reference whenever state has not changed, avoiding redundant session entries.

## 5. Cross-Model `thoughtSignature` & `thinkingLevel` Handling

When switching from `gemini-4-neon` to `gemini-helium` (or `gemini-4-hydrogen`) mid-turn on `google-vertex` or `google` (`google-generative-ai`), `pi-ai` strips provider-specific thinking signatures when replaying prior turns across different models, which causes Vertex/Gemini to reject the payload with HTTP 400.

`pi-gemini-router` hooks `before_provider_request` (when routing through `gemini-router`) to:
1. Rewrite `thinkingConfig.thinkingBudget` to `thinkingConfig.thinkingLevel` for `gemini-helium` if `@earendil-works/pi-ai` does not yet recognize `gemini-helium` as a `thinkingLevel`-only model (a no-op once `pi-ai` sends `thinkingLevel` natively).
2. Inject `thoughtSignature: "skip_thought_signature_validator"` on the first unsigned `functionCall` part of each `role: "model"` turn in `payload.contents`.

For `google-ai-ultra` (`google-interactions` API), payloads use `input` instead of `contents` and `pi-ai` already handles `skip_thought_signature_validator` and `thinking_level` natively, so the hook leaves them untouched.
