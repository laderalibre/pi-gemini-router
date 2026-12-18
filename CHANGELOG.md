# Changelog

All notable changes to `pi-gemini-router` are documented in this file.

## [Unreleased]

### Added
- Prefer `gemini-helium` for `standard`, `quick`, `implementation`, and `direct` routing, falling back automatically to `gemini-4-hydrogen` when `gemini-helium` is not registered in Pi's model catalog.
- Added `ensureGeminiThinkingLevel` workaround on `before_provider_request` so `gemini-helium` works on `google-vertex` and `google` in `@earendil-works/pi-ai` v1.10.0 (which otherwise sends `thinkingBudget` instead of `thinkingLevel`).
- With `google-vertex` on Application Default Credentials, classification runs on Vertex AI with `gemini-decision-2` (Preview), using the same identity and project as inference. No AI Studio API key is needed in this mode.

### Changed
- Unified classification on **`gemini-decision-2`** across both Vertex AI (ADC) and the Gemini Developer API (`v1beta/decisions`), removing `gemini-decision-1` and unifying tier thresholds in `DECISION_THRESHOLDS` (`complex >= 0.40`, `quick >= 0.60`).
- With `google-vertex` on ADC, a configured Decisions API key is no longer used.

---

## [1.0.0] - 2026-12-11

### Added
- Packaged as an installable Pi package (`pi-package`) exposing `gemini-router/auto`.
- Support for `google-ai-ultra` (Google AI Ultra subscription pilot in Pi) alongside `google-vertex` and `google`, with automatic priority (`google-ai-ultra` → `google-vertex` → `google`) and `GEMINI_ROUTER_PROVIDER` override.
- Dedicated `GEMINI_DECISIONS_API_KEY` and `~/.config/pi/gemini-decisions-api-key` lookup before `GEMINI_API_KEY` / `~/.config/pi/gemini-api-key`, plus fallback to Pi's stored `/login google` credential (`ctx.modelRegistry.getApiKeyForProvider("google")`).
- Guardrail ensuring failed first turns (no prior successful assistant message) never trigger warm-cache assumptions.

### Fixed
- Allow stepping down from `xhigh` to `high` on Neon during subsequent user turns when the user lowers the thinking level in Pi.
- Clear the `HTTP <status>` status badge on successful `message_end` events so `google-vertex` and `google` (which only emit `after_provider_response` on error retries) do not leave stale error badges in the footer.
- Scope `before_provider_request` `thoughtSignature` injection to sessions actively routing via `gemini-router`.

---

## [0.5.0] - 2026-12-06

### Added
- Idle TTL cache invalidation for Gemini 4 KV caches (`180s` for Neon, `600s` for Hydrogen) measured from `timestamp + durationMs` of the last successful assistant message, ignoring `error`/`aborted` messages.
- Automatic cache invalidation on `compaction` and `branch_summary` branch entries.
- `<skill name="...">...</skill>` wrapper sanitization in `recentUserText()` so skill invocations do not flood the classifier with skill instructions while preserving quoted `<skill>` blocks.
- Extended JSONL telemetry (`idleMs`, `ttlExpired`, `compactionInvalidated`, `prevInputTokens`, `prevCacheRead`, `promptChars`, `probs`) without ever logging prompt text.

---

## [0.4.0] - 2026-11-28

### Changed
- **KV-cache preservation for `(model, thinking_level)`:**
  - Unified `gemini-4-hydrogen` at `high` during `implementation` (`standard`/`complex`) to avoid `high → low` cache misses right after Neon hands off an edit.
  - Added warm-high lock on Hydrogen so quick follow-up turns (`"ok"`, `"thanks"`) stay at `high` instead of invalidating the cached prefix by dropping to `low`.
  - Changed Neon's default thinking level from forced `xhigh` to `high` (with `xhigh` opt-in when selected in Pi), avoiding unnecessary reasoning latency/token spikes on routine `complex` turns.
  - Added `stickyThinking` during mid-turn continuations/retries and reused `request.state` by reference to avoid redundant branch entries.

---

## [0.3.0] - 2026-11-25

### Changed
- Replaced generative LLM pre-classification with **Gemini Decision 1** (`gemini-decision-1` via `POST /v1beta/decisions`, 0 output tokens and calibrated probabilities).
- Added safe fallback to `standard` (`gemini-4-hydrogen`) when no API key is configured, on HTTP errors, or on timeout (>4 s), while propagating caller `AbortSignal` cancellations cleanly.
- Added HTTP `>= 400` status reporting via `after_provider_response`.

---

## [0.2.0] - 2026-11-24

### Changed
- Simplified virtual model profiles down to a single `gemini-router/auto` (`gemini-4-neon` → `gemini-4-hydrogen`) after testing showed multi-tier heuristic escalation added complexity without organic wins.
- Added automatic detection between `google-vertex` and `google`, skipping classification when only one model is authenticated.
- Improved privacy in `recentUserText()`: sends only the current user message (up to 16,000 chars) and up to 2,000 chars of the previous user message, stripping all assistant replies and tool outputs.

---

## [0.1.0] - 2026-11-22

### Added
- Initial `gemini-router` extension with `registerVirtualModel`, planning-to-implementation phase transition on `edit`/`write`, `/router reset` and `/router status` commands, and JSONL telemetry.
- Added `ensureGeminiThoughtSignatures` (`before_provider_request` hook injecting `skip_thought_signature_validator`) to prevent HTTP 400 errors when switching between Gemini 3+/4+ models within the same tool loop.
