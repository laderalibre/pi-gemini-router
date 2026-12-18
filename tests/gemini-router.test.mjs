import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ROUTER_PATH = resolve(import.meta.dirname, '..', 'extensions', 'gemini-router.ts');
const LIVE = process.env.GEMINI_ROUTER_LIVE === '1';

const {
	SKIP_THOUGHT_SIGNATURE_VALIDATOR,
	classifyPrompt,
	ensureGeminiThinkingLevel,
	ensureGeminiThoughtSignatures,
	orderedProviders,
	parseDecisionAnswer,
	recentUserText,
	registerRouterExtension,
	resolveVertexAccess,
	resolveDecisionsApiKey,
	sanitizeSkillInvocation,
	tierFromProbabilities,
} = await import(pathToFileURL(ROUTER_PATH).href);

const ULTRA = 'google-ai-ultra';
const VERTEX = 'google-vertex';
const GOOGLE = 'google';
const NEON = 'gemini-4-neon';
const HELIUM = 'gemini-helium';
const HYDROGEN = 'gemini-4-hydrogen';

const userMsg = (content) => ({ role: 'user', content });
const assistantMsg = (content) => ({ role: 'assistant', content });
const toolResultMsg = (toolName, content, isError = false, extra = {}) => ({
	role: 'toolResult',
	toolName,
	content,
	isError,
	...extra,
});

const PROBS_BY_TIER = {
	quick: { quick: 0.9, standard: 0.1, complex: 0 },
	standard: { quick: 0.1, standard: 0.8, complex: 0.1 },
	complex: { quick: 0, standard: 0.2, complex: 0.8 },
};

const decisionResponse = (tierOrProbs, status = 200) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => ({
		answers: {
			complexity: {
				type: 'choice',
				probabilities: typeof tierOrProbs === 'string' ? PROBS_BY_TIER[tierOrProbs] : tierOrProbs,
			},
		},
	}),
});

const tierClassifier = (tierOrFn, extraDeps = {}) => ({
	getApiKey: async () => 'test-key',
	fetchImpl: async (url, init) => {
		const tier = typeof tierOrFn === 'function' ? tierOrFn(url, init) : tierOrFn;
		return decisionResponse(tier);
	},
	...extraDeps,
});

function makeCtx(availableByProvider = { [ULTRA]: [NEON, HELIUM] }, branchEntries = [], authProviders) {
	const byProvider = Array.isArray(availableByProvider)
		? { [ULTRA]: availableByProvider }
		: availableByProvider;
	const authed = authProviders ? new Set(authProviders) : new Set(Object.keys(byProvider));

	return {
		modelRegistry: {
			find(provider, id) {
				const list = byProvider[provider];
				if (!Array.isArray(list) || !list.includes(id)) return undefined;
				return { provider, id };
			},
			hasConfiguredAuth(model) {
				return authed.has(model.provider);
			},
		},
		sessionManager: {
			getBranch() {
				return branchEntries;
			},
			getSessionId() {
				return 'test-session-123';
			},
		},
	};
}

function registerAll(deps = {}) {
	const registered = new Map();
	const pi = {
		registerVirtualModel(def) {
			registered.set(`${def.provider}/${def.id}`, def);
		},
		on() {},
		registerCommand() {},
	};
	registerRouterExtension(pi, {
		telemetryPath: null,
		prewarm: false,
		getApiKey: async () => 'test-key',
		getVertexAccess: async () => undefined,
		...deps,
	});
	return registered;
}

describe('1. Virtual model registration', () => {
	test('registers gemini-router/auto with Gemini 4 context limits and thinking levels', () => {
		const models = registerAll();
		assert.deepEqual([...models.keys()], ['gemini-router/auto']);
		const def = models.get('gemini-router/auto');
		assert.equal(def.contextWindow, 1_048_576);
		assert.equal(def.maxTokens, 65_536);
		assert.deepEqual(def.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
	});
});

describe('2. recentUserText — privacy, formatting, and skill sanitization', () => {
	test('sends only current user message and up to 2,000 chars of previous user message; ignores assistant and tool results', () => {
		const messages = [
			userMsg('Very old message that must not be sent'),
			assistantMsg('Old assistant answer'),
			userMsg('Previous: ' + 'x'.repeat(2_500)),
			assistantMsg('SECRET_ASSISTANT_TEXT'),
			toolResultMsg('bash', 'SECRET_TOOL_OUTPUT'),
			userMsg('Do it.'),
		];

		const text = recentUserText(messages);
		assert.doesNotMatch(text, /Very old message/);
		assert.doesNotMatch(text, /SECRET_ASSISTANT_TEXT/);
		assert.doesNotMatch(text, /SECRET_TOOL_OUTPUT/);
		assert.match(text, /^Do it\.\n\nPrevious user message \(context only\):\nPrevious: x{1990}$/);
	});

	test('extracts text blocks from structured content arrays', () => {
		const messages = [
			userMsg([
				{ type: 'text', text: 'Previous context' },
				{ type: 'image', data: 'base64...' },
			]),
			userMsg([
				{ type: 'text', text: 'Line 1' },
				{ type: 'text', text: 'Line 2' },
			]),
		];
		assert.equal(
			recentUserText(messages),
			'Line 1\nLine 2\n\nPrevious user message (context only):\nPrevious context',
		);
	});

	test('returns empty string when there is no user message or current is blank', () => {
		assert.equal(recentUserText([]), '');
		assert.equal(recentUserText([assistantMsg('hi'), toolResultMsg('read', 'ok')]), '');
		assert.equal(recentUserText([userMsg('prev'), userMsg('   \n\t  ')]), '');
	});

	test('respects 16,000 char cap and summarizes leading <skill> blocks without altering quoted ones', () => {
		const skillOnly =
			'<skill name="review" location="/tmp/SKILL.md">\nReferences are relative to /tmp.\n\n# Code Review\n\nAudit diffs carefully for correctness.\n\n' +
			'x'.repeat(3_000) +
			'\n</skill>';
		const summarized = sanitizeSkillInvocation(skillOnly);
		assert.equal(summarized, '[skill: review] Audit diffs carefully for correctness.');

		const skillWithArgs =
			'<skill name="explain" location="/tmp/SKILL.md">\n# Explain\n\nLong body\n</skill>\n\nwhat is a KV cache';
		assert.equal(sanitizeSkillInvocation(skillWithArgs), '[skill: explain]\nwhat is a KV cache');

		const quotedSkill = 'Inspect this block:\n\n<skill name="x" location="/tmp/SKILL.md">\nbody\n</skill>';
		assert.equal(sanitizeSkillInvocation(quotedSkill), quotedSkill);

		const longCurrent = 'a'.repeat(16_050);
		assert.equal(recentUserText([userMsg('prev'), userMsg(longCurrent)]), 'a'.repeat(16_000));
	});
});

describe('3. classifyPrompt & API key resolution', () => {
	test('prefers GEMINI_DECISIONS_API_KEY and dedicated key file over GEMINI_API_KEY', async () => {
		const prevDecisions = process.env.GEMINI_DECISIONS_API_KEY;
		const prevGemini = process.env.GEMINI_API_KEY;
		const missing = '/nonexistent-pi-router-key-file';
		try {
			process.env.GEMINI_DECISIONS_API_KEY = 'decisions-only-key';
			process.env.GEMINI_API_KEY = 'shared-gemini-key';
			assert.equal(
				await resolveDecisionsApiKey({ decisionsKeyFile: missing, geminiKeyFile: missing }),
				'decisions-only-key',
			);

			delete process.env.GEMINI_DECISIONS_API_KEY;
			assert.equal(
				await resolveDecisionsApiKey({ decisionsKeyFile: missing, geminiKeyFile: missing }),
				'shared-gemini-key',
			);

			delete process.env.GEMINI_API_KEY;
			assert.equal(
				await resolveDecisionsApiKey({
					decisionsKeyFile: missing,
					geminiKeyFile: missing,
					ctx: { modelRegistry: { getApiKeyForProvider: async (p) => (p === 'google' ? 'oauth-login-key' : undefined) } },
				}),
				'oauth-login-key',
			);
		} finally {
			if (prevDecisions === undefined) delete process.env.GEMINI_DECISIONS_API_KEY;
			else process.env.GEMINI_DECISIONS_API_KEY = prevDecisions;
			if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
			else process.env.GEMINI_API_KEY = prevGemini;
		}
	});

	test('calls v1beta/decisions with gemini-decision-2 and sends only user prompt text', async () => {
		let calls = 0;
		const { tier, classifier, fallback, probs } = await classifyPrompt(
			{
				messages: [
					userMsg('Multi-region failover design'),
					toolResultMsg('read', 'MUST_NOT_LEAK'),
					userMsg('Go ahead.'),
				],
			},
			{
				getApiKey: async () => 'test-key',
				fetchImpl: async (url, init) => {
					calls += 1;
					assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
					assert.equal(init.method, 'POST');
					assert.equal(init.headers['x-goog-api-key'], 'test-key');
					const body = JSON.parse(init.body);
					assert.equal(body.model, 'gemini-decision-2');
					const input = JSON.parse(body.input);
					assert.match(input.prompt, /^Go ahead\./);
					assert.match(input.prompt, /Multi-region failover design/);
					assert.doesNotMatch(input.prompt, /MUST_NOT_LEAK/);
					return decisionResponse('complex');
				},
			},
		);

		assert.equal(calls, 1);
		assert.equal(tier, 'complex');
		assert.equal(classifier, 'gemini-decision-2');
		assert.equal(fallback, false);
		assert.deepEqual(probs, PROBS_BY_TIER.complex);
	});

	test('parseDecisionAnswer applies thresholds and rejects malformed answers', () => {
		assert.equal(tierFromProbabilities({ type: 'choice', probabilities: { quick: 0.6, standard: 0.4, complex: 0 } }), 'quick');
		assert.equal(tierFromProbabilities({ type: 'choice', probabilities: { quick: 0.59, standard: 0.41, complex: 0 } }), 'standard');
		assert.equal(tierFromProbabilities({ type: 'choice', probabilities: { quick: 0, standard: 0.6, complex: 0.4 } }), 'complex');
		assert.equal(tierFromProbabilities({ type: 'choice', probabilities: { quick: 0, standard: 0.61, complex: 0.39 } }), 'standard');
		assert.deepEqual(parseDecisionAnswer({ type: 'choice', probabilities: { quick: 0.1, standard: 0.2, complex: 0.7 } }), {
			tier: 'complex',
			probs: { quick: 0.1, standard: 0.2, complex: 0.7 },
		});
		assert.equal(tierFromProbabilities({ type: 'choice', probabilities: { quick: 0.5, standard: 0.5, complex: 0.5 } }), undefined);
		assert.equal(tierFromProbabilities({ type: 'other' }), undefined);
		assert.equal(tierFromProbabilities(null), undefined);
	});

	test('falls back safely to standard on missing key, HTTP error, timeout, and unparseable payload', async () => {
		const noKey = await classifyPrompt(
			{ messages: [userMsg('hello')] },
			{ getApiKey: async () => undefined, fetchImpl: async () => { throw new Error('should not fetch'); } },
		);
		assert.equal(noKey.tier, 'standard');
		assert.equal(noKey.fallback, true);
		assert.equal(noKey.fallbackReason, 'no_api_key');

		for (const fetchImpl of [
			async () => decisionResponse('complex', 500),
			async () => ({ ok: true, status: 200, json: async () => ({ answers: {} }) }),
			async () => { throw new TypeError('network down'); },
		]) {
			const res = await classifyPrompt({ messages: [userMsg('architect system')] }, { getApiKey: async () => 'k', fetchImpl });
			assert.equal(res.tier, 'standard');
			assert.equal(res.fallback, true);
		}

		const timedOut = await classifyPrompt(
			{ messages: [userMsg('architect system')] },
			{
				timeoutMs: 15,
				getApiKey: async () => 'k',
				fetchImpl: (_url, { signal }) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(signal.reason), { once: true });
					}),
			},
		);
		assert.equal(timedOut.tier, 'standard');
		assert.equal(timedOut.fallback, true);
		assert.equal(timedOut.fallbackReason, 'timeout');
	});

	test('propagates caller AbortSignal instead of degrading to fallback', async () => {
		const controller = new AbortController();
		const pending = classifyPrompt(
			{ messages: [userMsg('design')], signal: controller.signal },
			{
				timeoutMs: 5_000,
				getApiKey: async () => 'k',
				fetchImpl: (_url, { signal }) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
					}),
			},
		);
		controller.abort(new Error('user-cancelled'));
		await assert.rejects(pending, /user-cancelled/);
	});
});

describe('4. Provider detection (google-ai-ultra / google-vertex / google) & overrides', () => {
	test('prefers google-ai-ultra > google-vertex > google by default, and respects preferredProvider / GEMINI_ROUTER_PROVIDER', async () => {
		assert.deepEqual(orderedProviders(), [ULTRA, VERTEX, GOOGLE]);
		assert.deepEqual(orderedProviders(undefined, VERTEX), [VERTEX, ULTRA, GOOGLE]);
		assert.deepEqual(orderedProviders(GOOGLE, VERTEX), [GOOGLE, VERTEX, ULTRA]);

		const allAvailable = {
			[ULTRA]: [NEON, HELIUM],
			[VERTEX]: [NEON, HELIUM],
			[GOOGLE]: [NEON, HELIUM],
		};

		const defaultModels = registerAll(tierClassifier('complex'));
		const rUltra = await defaultModels.get('gemini-router/auto').route(
			{ reason: 'user', messages: [userMsg('architect')], thinkingLevel: 'high' },
			makeCtx(allAvailable, [], [ULTRA, VERTEX, GOOGLE]),
		);
		assert.equal(rUltra.model.provider, ULTRA);
		assert.equal(rUltra.model.id, NEON);

		// Even if GEMINI_API_KEY is set, google-ai-ultra wins over google
		const rUltraPlusApiKey = await defaultModels.get('gemini-router/auto').route(
			{ reason: 'user', messages: [userMsg('architect')], thinkingLevel: 'high' },
			makeCtx(allAvailable, [], [ULTRA, GOOGLE]),
		);
		assert.equal(rUltraPlusApiKey.model.provider, ULTRA);

		// Vertex-only user
		const rVertexOnly = await defaultModels.get('gemini-router/auto').route(
			{ reason: 'user', messages: [userMsg('architect')], thinkingLevel: 'high' },
			makeCtx(allAvailable, [], [VERTEX]),
		);
		assert.equal(rVertexOnly.model.provider, VERTEX);

		// Vertex pinned via preferredProvider / GEMINI_ROUTER_PROVIDER when Ultra is also connected
		const vertexPinned = registerAll(tierClassifier('complex', { preferredProvider: VERTEX }));
		const rPinned = await vertexPinned.get('gemini-router/auto').route(
			{ reason: 'user', messages: [userMsg('architect')], thinkingLevel: 'high' },
			makeCtx(allAvailable, [], [ULTRA, VERTEX, GOOGLE]),
		);
		assert.equal(rPinned.model.provider, VERTEX);
	});

	test('skips classification when only a single physical model is available, and uses low for direct requests', async () => {
		let classifyCalls = 0;
		const models = registerAll(tierClassifier(() => { classifyCalls += 1; return 'complex'; }));
		const auto = models.get('gemini-router/auto');

		const single = await auto.route(
			{ reason: 'user', messages: [userMsg('design')], thinkingLevel: 'high' },
			makeCtx({ [GOOGLE]: [HELIUM] }),
		);
		assert.equal(single.model.provider, GOOGLE);
		assert.equal(single.model.id, HELIUM);
		assert.equal(single.thinkingLevel, 'high');
		assert.equal(classifyCalls, 0);

		const direct = await auto.route(
			{ reason: 'direct', messages: [userMsg('compact')], thinkingLevel: 'high' },
			makeCtx(),
		);
		assert.equal(direct.model.id, HELIUM);
		assert.equal(direct.thinkingLevel, 'low');
		assert.equal(direct.state, undefined);
		assert.equal(classifyCalls, 0);
	});

	test('prefers gemini-helium over gemini-4-hydrogen and falls back to gemini-4-hydrogen when helium is absent', async () => {
		const models = registerAll(tierClassifier('standard'));
		const auto = models.get('gemini-router/auto');

		const both = await auto.route(
			{ reason: 'user', messages: [userMsg('fix bug')], thinkingLevel: 'medium' },
			makeCtx({ [VERTEX]: [NEON, HELIUM, HYDROGEN] }),
		);
		assert.equal(both.model.id, HELIUM);

		const legacyOnly = await auto.route(
			{ reason: 'user', messages: [userMsg('fix bug')], thinkingLevel: 'medium' },
			makeCtx({ [VERTEX]: [NEON, HYDROGEN] }),
		);
		assert.equal(legacyOnly.model.id, HYDROGEN);
	});

	test('throws a clear error when no supported provider has models configured', async () => {
		const models = registerAll(tierClassifier('complex'));
		await assert.rejects(
			models.get('gemini-router/auto').route(
				{ reason: 'user', messages: [userMsg('design')], thinkingLevel: 'medium' },
				makeCtx({}),
			),
			/No Gemini router models/,
		);
	});
});

describe('5. State machine, KV cache preservation, and nested tool edits', () => {
	test('steps down from Neon to Hydrogen on first successful edit/write (direct or nested) and stays in Hydrogen until new complex turn', async () => {
		let nextTier = 'complex';
		let classifyCalls = 0;
		const models = registerAll(tierClassifier(() => { classifyCalls += 1; return nextTier; }));
		const auto = models.get('gemini-router/auto');
		const ctx = makeCtx();

		const r1 = await auto.route({ reason: 'user', messages: [userMsg('design distributed lock')], thinkingLevel: 'medium' }, ctx);
		assert.equal(r1.model.id, NEON);
		assert.equal(r1.thinkingLevel, 'high');
		assert.deepEqual(r1.state, { phase: 'planning', tier: 'complex', model: NEON, provider: ULTRA });

		// Read-only continuation stays on Neon
		const afterRead = await auto.route(
			{ reason: 'continuation', messages: [userMsg('design'), toolResultMsg('read', 'ok')], state: r1.state, thinkingLevel: 'medium' },
			ctx,
		);
		assert.equal(afterRead.model.id, NEON);
		assert.equal(afterRead.state.phase, 'planning');

		// Nested write inside codemode triggers step-down to Hydrogen
		const afterNestedWrite = await auto.route(
			{
				reason: 'continuation',
				messages: [
					userMsg('design'),
					toolResultMsg('codemode', 'ok', false, { nestedCalls: { calls: [{ name: 'write', status: 'ok' }] } }),
				],
				state: r1.state,
				thinkingLevel: 'medium',
			},
			ctx,
		);
		assert.equal(afterNestedWrite.model.id, HELIUM);
		assert.equal(afterNestedWrite.thinkingLevel, 'high');
		assert.deepEqual(afterNestedWrite.state, { phase: 'implementation', tier: 'complex', model: HELIUM, provider: ULTRA });

		// Follow-up standard turn stays on Helium
		nextTier = 'standard';
		const followUp = await auto.route(
			{
				reason: 'user',
				messages: [userMsg('design'), toolResultMsg('write', 'ok'), userMsg('add unit tests')],
				state: afterNestedWrite.state,
				thinkingLevel: 'medium',
			},
			ctx,
		);
		assert.equal(followUp.model.id, HELIUM);
		assert.equal(followUp.thinkingLevel, 'high');
		assert.equal(classifyCalls, 2);
	});

	test('preserves warm Helium high KV cache across quick follow-ups until /router reset or TTL expiry', async () => {
		let nowMs = 1_000_000;
		let nextTier = 'standard';
		const branchEntries = [];
		const commands = new Map();
		const models = new Map();
		const pi = {
			registerVirtualModel(def) {
				models.set(`${def.provider}/${def.id}`, def);
			},
			registerCommand(name, opts) {
				commands.set(name, opts);
			},
			appendEntry(customType, data) {
				branchEntries.push({ type: 'custom', customType, data });
			},
			on() {},
		};
		registerRouterExtension(pi, {
			telemetryPath: null,
			prewarm: false,
			now: () => nowMs,
			...tierClassifier(() => nextTier),
		});

		const ctx = { ...makeCtx({ [ULTRA]: [NEON, HELIUM] }, branchEntries), ui: { notify() {} } };
		const auto = models.get('gemini-router/auto');

		const r1 = await auto.route({ reason: 'user', messages: [userMsg('fix bug')], thinkingLevel: 'medium' }, ctx);
		assert.equal(r1.model.id, HELIUM);
		assert.equal(r1.thinkingLevel, 'high');

		// Quick follow-up within 10 min keeps high + same state reference
		nextTier = 'quick';
		nowMs = 1_100_000;
		const r2 = await auto.route(
			{
				reason: 'user',
				messages: [
					userMsg('fix bug'),
					{ role: 'assistant', content: 'done', stopReason: 'stop', timestamp: 1_000_000, durationMs: 2_000 },
					userMsg('thanks'),
				],
				state: r1.state,
				thinkingLevel: 'medium',
			},
			ctx,
		);
		assert.equal(r2.model.id, HELIUM);
		assert.equal(r2.thinkingLevel, 'high');
		assert.equal(r2.state, r1.state);

		// /router reset drops back to low
		await commands.get('router').handler('reset', ctx);
		const r3 = await auto.route({ reason: 'user', messages: [userMsg('hi')], state: r2.state, thinkingLevel: 'medium' }, ctx);
		assert.equal(r3.thinkingLevel, 'low');
		assert.equal(r3.state.resetEpoch, 1);

		await commands.get('router').handler('status', {
			...ctx,
			model: { provider: 'gemini-router', id: 'auto' },
			ui: {
				notify(msg) {
					assert.match(msg, /classifier: gemini-decision-2 ok \(\d+ms, quick\) \| resets: 1/);
				},
			},
		});
	});

	test('re-classifies Neon after >= 180s idle TTL or compaction, and supports opt-in xhigh', async () => {
		let nowMs = 1_000_000;
		let nextTier = 'complex';
		let classifyCalls = 0;
		const models = registerAll({
			now: () => nowMs,
			...tierClassifier(() => { classifyCalls += 1; return nextTier; }),
		});
		const auto = models.get('gemini-router/auto');

		const r1 = await auto.route(
			{ reason: 'user', messages: [userMsg('architect')], thinkingLevel: 'xhigh' },
			makeCtx(),
		);
		assert.equal(r1.model.id, NEON);
		assert.equal(r1.thinkingLevel, 'xhigh');

		// 120s since assistant finished (timestamp + durationMs) -> stays on Neon
		nowMs = 1_300_000;
		nextTier = 'quick';
		const msgsHot = [
			userMsg('architect'),
			{ role: 'assistant', content: 'plan', stopReason: 'stop', timestamp: 1_000_000, durationMs: 180_000 },
			userMsg('ok'),
		];
		const rHot = await auto.route({ reason: 'user', messages: msgsHot, state: r1.state, thinkingLevel: 'medium' }, makeCtx());
		assert.equal(rHot.model.id, NEON);
		assert.equal(classifyCalls, 1);

		// >= 180s since assistant finished -> re-classifies and drops to Helium/low
		nowMs = 1_380_000;
		const rCold = await auto.route({ reason: 'user', messages: msgsHot, state: r1.state, thinkingLevel: 'medium' }, makeCtx());
		assert.equal(classifyCalls, 2);
		assert.equal(rCold.model.id, HELIUM);
		assert.equal(rCold.thinkingLevel, 'low');

		// Compaction invalidates Neon cache even when idleMs < 180s
		nowMs = 1_200_000;
		const compactedCtx = makeCtx({ [ULTRA]: [NEON, HELIUM] }, [
			{ type: 'message', message: { role: 'assistant', stopReason: 'stop' } },
			{ type: 'compaction', summary: 'summary' },
		]);
		const rCompacted = await auto.route({ reason: 'user', messages: msgsHot, state: r1.state, thinkingLevel: 'medium' }, compactedCtx);
		assert.equal(classifyCalls, 3);
		assert.equal(rCompacted.model.id, HELIUM);

		// Failed first turn (no successful assistant message yet) is never considered warm cache
		const failedTurnMsgs = [
			userMsg('architect'),
			{ role: 'assistant', content: '', stopReason: 'error' },
			userMsg('ok'),
		];
		const rAfterFailedTurn = await auto.route(
			{ reason: 'user', messages: failedTurnMsgs, state: r1.state, thinkingLevel: 'medium' },
			makeCtx(),
		);
		assert.equal(classifyCalls, 4);
		assert.equal(rAfterFailedTurn.model.id, HELIUM);

		// User lowering thinkingLevel from xhigh back to high/medium on Neon is honored when cache is warm
		nextTier = 'complex';
		const msgsAfterXhigh = [
			userMsg('architect'),
			{ role: 'assistant', content: 'plan', stopReason: 'stop', timestamp: 1_000_000, durationMs: 10_000 },
			userMsg('continue'),
		];
		nowMs = 1_050_000;
		const rStepDownThinking = await auto.route(
			{
				reason: 'user',
				messages: msgsAfterXhigh,
				state: r1.state,
				previous: { model: { provider: ULTRA, id: NEON }, thinkingLevel: 'xhigh' },
				thinkingLevel: 'high',
			},
			makeCtx(),
		);
		assert.equal(rStepDownThinking.model.id, NEON);
		assert.equal(rStepDownThinking.thinkingLevel, 'high');
	});
});

describe('6. thoughtSignature & thinkingLevel workarounds + HTTP error telemetry', () => {
	test('injects skip_thought_signature_validator for gemini-helium and gemini-4 contents payloads and leaves google-ai-ultra input payloads untouched', () => {
		for (const modelId of [HELIUM, HYDROGEN]) {
			const vertexPayload = {
				model: modelId,
				contents: [
					{ role: 'user', parts: [{ text: 'run tools' }] },
					{
						role: 'model',
						parts: [
							{ functionCall: { name: 'read', args: { path: 'a' }, id: 'c1' } },
							{ functionCall: { name: 'write', args: { path: 'b' }, id: 'c2' } },
						],
					},
				],
			};
			const snapshot = structuredClone(vertexPayload);
			const patched = ensureGeminiThoughtSignatures(vertexPayload);
			assert.deepEqual(vertexPayload, snapshot);
			assert.equal(patched.contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE_VALIDATOR);
			assert.equal(patched.contents[1].parts[1].thoughtSignature, undefined);
		}

		// google-ai-ultra (google-interactions) uses `input` instead of `contents`
		const ultraPayload = {
			model: HELIUM,
			store: false,
			input: [{ type: 'thought', signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR }],
		};
		assert.equal(ensureGeminiThoughtSignatures(ultraPayload), undefined);
	});

	test('rewrites thinkingBudget to thinkingLevel for gemini-helium when pi-ai sends budgetTokens, and leaves native thinkingLevel untouched', async () => {
		const handlers = new Map();
		const models = new Map();
		const pi = {
			registerVirtualModel(def) {
				models.set(`${def.provider}/${def.id}`, def);
			},
			on(event, fn) {
				handlers.set(event, fn);
			},
			registerCommand() {},
		};
		registerRouterExtension(pi, { telemetryPath: null, prewarm: false, ...tierClassifier('quick') });

		const auto = models.get('gemini-router/auto');
		await auto.route({ reason: 'user', messages: [userMsg('hi')], thinkingLevel: 'medium' }, makeCtx({ [VERTEX]: [NEON, HELIUM] }));

		const beforeReq = handlers.get('before_provider_request');
		const vertexHeliumPayload = {
			model: HELIUM,
			contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
			config: { thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } },
		};
		const snapshot = structuredClone(vertexHeliumPayload);
		const patched = beforeReq(
			{ type: 'before_provider_request', payload: vertexHeliumPayload },
			{ model: { provider: 'gemini-router', id: 'auto' } },
		);
		assert.deepEqual(vertexHeliumPayload, snapshot);
		assert.equal(patched.config.thinkingConfig.thinkingLevel, 'LOW');
		assert.equal('thinkingBudget' in patched.config.thinkingConfig, false);

		// Already-native thinkingLevel passes through untouched
		assert.equal(
			ensureGeminiThinkingLevel({
				model: HELIUM,
				config: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } },
			}),
			undefined,
		);
		// Non-helium models pass through untouched
		assert.equal(
			ensureGeminiThinkingLevel({
				model: HYDROGEN,
				config: { thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } },
			}),
			undefined,
		);
	});

	test('records HTTP >= 400 in telemetry without prompt text and clears UI status on 200 or successful message_end', async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), 'pi-gemini-router-test-'));
		const telemetryPath = join(tmpDir, 'telemetry.jsonl');
		try {
			const handlers = new Map();
			const statuses = [];
			const pi = {
				registerVirtualModel() {},
				on(event, fn) {
					handlers.set(event, fn);
				},
				registerCommand() {},
			};
			registerRouterExtension(pi, { telemetryPath, prewarm: false, getApiKey: async () => 'k' });

			const after = handlers.get('after_provider_response');
			const messageEnd = handlers.get('message_end');
			const beforeReq = handlers.get('before_provider_request');
			const ctx = {
				model: { provider: 'gemini-router', id: 'auto' },
				hasUI: true,
				sessionManager: { getSessionId: () => 's1' },
				ui: { setStatus: (k, v) => statuses.push([k, v]) },
			};
			after({ type: 'after_provider_response', status: 429, headers: { 'retry-after': '10' } }, ctx);
			after({ type: 'after_provider_response', status: 200, headers: {} }, ctx);
			after({ type: 'after_provider_response', status: 503, headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' } }, ctx);
			messageEnd({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }, ctx);

			assert.deepEqual(statuses, [
				['gemini-router', 'HTTP 429 (retry-after: 10s)'],
				['gemini-router', undefined],
				['gemini-router', 'HTTP 503 (retry-after: Wed, 21 Oct 2026 07:28:00 GMT)'],
				['gemini-router', undefined],
			]);

			// before_provider_request leaves other providers untouched when router is not active
			const otherResult = beforeReq(
				{
					type: 'before_provider_request',
					payload: {
						model: HYDROGEN,
						contents: [{ role: 'model', parts: [{ functionCall: { name: 'write', args: {} } }] }],
					},
				},
				{ model: { provider: VERTEX, id: HYDROGEN } },
			);
			assert.equal(otherResult, undefined);

			await new Promise((r) => setTimeout(r, 40));
			const events = readFileSync(telemetryPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
			assert.equal(events.length, 2);
			assert.equal(events[0].event, 'provider_error');
			assert.equal(events[0].status, 429);
			assert.equal(events[1].status, 503);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});


describe('Vertex AI classifier (gemini-decision-2 through ADC)', () => {
	const messages = [userMsg('hello')];
	const access = { project: 'my-project', location: 'us-central1', token: 'vertex-token' };
	const noKey = async () => {
		throw new Error('must not read the Developer API key');
	};

	test('calls the Vertex endpoint with a bearer token, its own model and thresholds', async () => {
		let call;
		const fetchImpl = async (url, init) => {
			call = { url, headers: init.headers, body: JSON.parse(init.body) };
			return decisionResponse({ quick: 0.18, standard: 0.4, complex: 0.42 });
		};
		const deps = { getApiKey: noKey, getVertexAccess: async () => access, fetchImpl };
		const res = await classifyPrompt({ messages }, deps, undefined, 'google-vertex');
		assert.equal(call.url, 'https://aiplatform.googleapis.com/v1beta1/projects/my-project/locations/global/decisions');
		assert.equal(call.headers.authorization, 'Bearer vertex-token');
		assert.equal(call.headers['x-goog-api-key'], undefined);
		assert.equal(call.headers['x-goog-user-project'], undefined);
		assert.equal(call.body.model, 'gemini-decision-2');
		assert.equal(res.classifier, 'gemini-decision-2');
		assert.equal(res.tier, 'complex'); // 0.42 >= 0.40 (DECISION_THRESHOLDS)

		deps.getVertexAccess = async () => ({ ...access, location: 'eu', quotaProject: 'billing' });
		await classifyPrompt({ messages }, deps, undefined, 'google-vertex');
		assert.equal(call.url, 'https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/my-project/locations/eu/decisions');
		assert.equal(call.headers['x-goog-user-project'], 'billing');
	});

	test('uses the Developer API without ADC or with another provider', async () => {
		const run = (provider, getVertexAccess) => {
			let url;
			return classifyPrompt(
				{ messages },
				{ getApiKey: async () => 'k', getVertexAccess, fetchImpl: async (u) => ((url = u), decisionResponse('quick')) },
				undefined,
				provider,
			).then((res) => [url, res.classifier]);
		};
		const developer = ['https://generativelanguage.googleapis.com/v1beta/decisions', 'gemini-decision-2'];
		assert.deepEqual(await run('google-vertex', async () => undefined), developer);
		assert.deepEqual(await run('google', noKey), developer);
	});

	test('falls back to standard, without using the Developer API, when ADC or Vertex fails', async () => {
		const run = (getVertexAccess, fetchImpl) =>
			classifyPrompt({ messages }, { getApiKey: noKey, getVertexAccess, fetchImpl }, undefined, 'google-vertex');
		const auth = await run(async () => {
			throw new Error('revoked');
		}, noKey);
		assert.deepEqual([auth.tier, auth.fallbackReason, auth.classifier], ['standard', 'vertex_auth', 'gemini-decision-2']);
		const http = await run(async () => access, async () => decisionResponse('quick', 403));
		assert.deepEqual([http.tier, http.fallbackReason, http.classifier], ['standard', 'http_403', 'gemini-decision-2']);
	});

	test('resolveVertexAccess signs the service account JWT, caches the token and ignores Vertex API keys', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'router-adc-'));
		try {
			const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
			const adcFile = join(dir, 'adc.json');
			const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
			writeFileSync(adcFile, JSON.stringify({ type: 'service_account', client_email: 'sa@example.com', private_key: pem }));
			const env = { GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_CLOUD_LOCATION: 'global', GOOGLE_APPLICATION_CREDENTIALS: adcFile };
			const ctxFor = (resolved) => ({ modelRegistry: { getProviderAuth: async () => resolved } });
			let calls = 0;
			const fetchImpl = async (url, init) => {
				calls += 1;
				assert.equal(url, 'https://oauth2.googleapis.com/token');
				const [header, claims, signature] = init.body.get('assertion').split('.');
				assert.ok(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url'));
				assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, 'sa@example.com');
				return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
			};
			const ctx = ctxFor({ auth: {}, env });
			const both = await Promise.all([resolveVertexAccess(ctx, fetchImpl), resolveVertexAccess(ctx, fetchImpl)]);
			await resolveVertexAccess(ctx, fetchImpl);
			assert.deepEqual(both[0], { project: 'p', location: 'global', token: 'tok' });
			assert.equal(calls, 1);
			assert.equal(await resolveVertexAccess(ctxFor({ auth: { apiKey: 'vertex-key' }, env }), fetchImpl), undefined);

			writeFileSync(
				adcFile,
				JSON.stringify({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r', quota_project_id: 'q' }),
			);
			const user = await resolveVertexAccess(ctx, async (_url, init) => {
				assert.equal(init.body.get('grant_type'), 'refresh_token');
				return { ok: true, status: 200, json: async () => ({ access_token: 'user-tok' }) };
			});
			assert.deepEqual([user.token, user.quotaProject], ['user-tok', 'q']);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('7. Pi CLI smoke test (requires GEMINI_ROUTER_LIVE=1)', { skip: !LIVE }, () => {
	test('pi -e ./extensions/gemini-router.ts --list-models exposes gemini-router/auto', async () => {
		const { stdout } = await execFileAsync('pi', ['-e', ROUTER_PATH, '--list-models'], { timeout: 15_000 });
		assert.match(stdout, /^gemini-router\s+auto\s+1\.0M\s+65\.5K/m);
	});
});
