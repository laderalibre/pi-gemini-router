# Architecture & KV-Cache Design

`pi-gemini-router` registers a single virtual model (`gemini-router/auto`) using Pi's [`pi.registerVirtualModel`](https://github.com/earendil-works/pi) API.

## 1. Provider Auto-Detection

At routing time, the extension checks `ctx.modelRegistry` in priority order:

1. Session-sticky provider (`request.state.provider` or `request.previous.model.provider`)
2. `GEMINI_ROUTER_PROVIDER` environment variable (if set to `google-ai-ultra`, `google-vertex`, or `google`)
3. Default order: `google-ai-ultra` → `google-vertex` → `google`

If only one of `gemini-4-neon` or `gemini-4-hydrogen` is authenticated, the router skips `gemini-decision-1` and dispatches directly to that model.

## 2. Classification with `gemini-decision-1`

For new user turns that require classification:
- Extracts only the latest user message (up to 16,000 chars) and up to 2,000 chars of the previous user message for pronoun/reference resolution.
- Summarizes leading Pi `<skill name="...">...</skill>` wrappers to `[skill: <name>] <args-or-summary>` so invoking a skill does not flood the classifier with skill instructions.
- Never includes assistant messages, tool calls, or tool results.
- Sends a single `choice` question to `POST https://generativelanguage.googleapis.com/v1beta/decisions`:
  - `complex >= 0.45` → `complex` (`gemini-4-neon`)
  - `quick >= 0.60` → `quick` (`gemini-4-hydrogen`)
  - otherwise → `standard` (`gemini-4-hydrogen`)

## 3. State Machine & Phase Transitions

```text
[User turn]
   │
   ├── single model available ──────────────▶ dispatch directly (no classify)
   ├── reason === "direct" ─────────────────▶ gemini-4-hydrogen (low)
   ├── Neon cache warm (<180s, no compact) ─▶ keep gemini-4-neon (no re-classify)
   └── classify with gemini-decision-1:
         ├── quick    ──▶ hydrogen (low, or high if Hydrogen cache warm <600s)
         ├── standard ──▶ hydrogen (high)
         └── complex  ──▶ neon (high, or xhigh if selected in Pi)
                              │
                              └── first successful edit/write in turn ──▶ implementation: hydrogen (high)
```

- `editedThisTurn()` checks both direct `edit`/`write` tool results and `nestedCalls` inside orchestrator tools like `codemode`.
- Once in `implementation` (`hydrogen`, `high`), all tool continuations and retries stay on `hydrogen` without re-classifying.
- A new user message (`reason === "user"`) re-evaluates: `complex` returns to `neon`; `standard` or `quick` returns to `planning` on `hydrogen`.

## 4. Why KV-Cache Preservation Matters

In Gemini 4, the implicit prompt KV cache is keyed by **`(model, thinking_level)`**:

- Keeping `(gemini-4-hydrogen, high)` across consecutive turns preserves the cached prefix.
- Dropping `high → low` on the same model for a short follow-up (`"ok"`, `"looks good"`) misses the `(hydrogen, high)` cache entry and forces a full prefix re-prefill — costing far more input tokens than the few reasoning tokens saved.

Accordingly:
1. Once Hydrogen has an active response and is warm at `high`, `quick` follow-ups remain at `high` (`cachePreserved: true` in telemetry) for up to `600 s` of idle time unless compacted or reset via `/router reset`.
2. Neon stays warm for `180 s` since the end of the last successful assistant message (`timestamp + durationMs`) so short follow-ups like `"Go ahead"` do not drop cache or re-classify.
3. If the first turn fails before any successful assistant response exists, both warm-cache flags stay `false` so the next user turn re-classifies cleanly.
4. `request.state` is returned by reference whenever state has not changed, avoiding redundant session entries.

## 5. Cross-Model `thoughtSignature` Handling

When switching from `gemini-4-neon` to `gemini-4-hydrogen` mid-turn on `google-vertex` or `google` (`google-generative-ai`), `pi-ai` strips provider-specific thinking signatures when replaying prior turns across different models, which causes Vertex/Gemini to reject the payload with HTTP 400.

`pi-gemini-router` hooks `before_provider_request` (when routing through `gemini-router`) and injects `thoughtSignature: "skip_thought_signature_validator"` on the first unsigned `functionCall` part of each `role: "model"` turn in `payload.contents`.

For `google-ai-ultra` (`google-interactions` API), payloads use `input` instead of `contents` and `pi-ai` already handles `skip_thought_signature_validator` natively, so the hook leaves them untouched.
