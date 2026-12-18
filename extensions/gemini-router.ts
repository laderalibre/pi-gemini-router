/**
 * Complexity router for Gemini in Pi (`gemini-router/auto`).
 *
 * Classifies incoming user requests with the Decisions API (0 output tokens): `gemini-decision-2` on
 * Vertex AI when `google-vertex` runs on ADC, `gemini-decision-1` on the Gemini Developer API otherwise,
 * and routes between `gemini-4-neon` (complex planning) and `gemini-helium` (standard / quick /
 * implementation, falling back to `gemini-4-hydrogen` if `gemini-helium` is not yet in the Pi model
 * catalog), preserving implicit KV caches keyed by `(model, thinking_level)`.
 *
 * Supported providers (auto-detected via `ctx.modelRegistry` in priority order):
 *   1. `google-ai-ultra`  (Google AI Ultra subscription in Pi)
 *   2. `google-vertex`    (Google Cloud Vertex AI)
 *   3. `google`           (Gemini Developer API key)
 *
 * Override priority with `GEMINI_ROUTER_PROVIDER=google-vertex|google-ai-ultra|google`.
 *
 * Classifier API key resolution (`gemini-decision-1`, not used with `google-vertex` + ADC):
 *   1. `GEMINI_DECISIONS_API_KEY` env var (recommended for Ultra/Vertex users so `google` chat
 *      models are not implicitly activated)
 *   2. `~/.config/pi/gemini-decisions-api-key`
 *   3. `GEMINI_API_KEY` env var
 *   4. `~/.config/pi/gemini-api-key`
 *   5. Stored `/login google` credential via `ctx.modelRegistry.getApiKeyForProvider("google")`
 *
 * If no key is configured, or the classifier fails/times out, the router safely falls back to
 * `"standard"` (`gemini-helium` or `gemini-4-hydrogen`, `high`).
 */

import { createHash, createSign } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

export const PROVIDERS = ["google-ai-ultra", "google-vertex", "google"] as const;
const NEON = "gemini-4-neon";
const HELIUM = "gemini-helium";
const HYDROGEN = "gemini-4-hydrogen";
const EXEC_MODELS = [HELIUM, HYDROGEN] as const;

const GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const GEMINI_DECISION_MODEL = "gemini-decision-1";
// Vertex AI only serves `gemini-decision-2`, whose probabilities need their own thresholds.
const VERTEX_DECISION_MODEL = "gemini-decision-2";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_ADC_FILE = join(homedir(), ".config", "gcloud", "application_default_credentials.json");
const DECISIONS_KEY_FILE = join(homedir(), ".config", "pi", "gemini-decisions-api-key");
const GEMINI_API_KEY_FILE = join(homedir(), ".config", "pi", "gemini-api-key");
const CLASSIFY_TIMEOUT_MS = 4_000;
const NEON_CACHE_IDLE_TTL_MS = 180_000;
const EXEC_CACHE_IDLE_TTL_MS = 600_000;

const EDIT_TOOLS = new Set(["edit", "write"]);
const TIERS = ["quick", "standard", "complex"] as const;
interface TierThresholds {
	complex: number;
	quick: number;
}
const DEVELOPER_THRESHOLDS: TierThresholds = { complex: 0.45, quick: 0.6 };
export const VERTEX_THRESHOLDS: TierThresholds = { complex: 0.4, quick: 0.6 };
const GEMINI_THOUGHT_SIGNATURE_MODEL_RE = /^gemini(?:-live)?-(?:(?:[3-9]|[1-9]\d)(?:\b|-)|helium(?:\b|-))/i;
const GEMINI_THINKING_LEVEL_ONLY_MODEL_RE = /^gemini-helium(?:\b|-)/i;
const ROUTER_RESET_ENTRY_TYPE = "gemini-router-reset";
const DEFAULT_TELEMETRY_PATH = join(homedir(), ".pi", "agent", "logs", "gemini-router-telemetry.jsonl");

const COMPLEXITY_QUESTION = {
	type: "choice",
	instructions:
		"Classify the current user request in `prompt`. Use the previous user message only to resolve references in the current request.",
	criteria: {
		quick: "Simple factual questions, greetings, status checks, or trivial one-line edits",
		standard: "Ordinary features, SQL/data models, bug fixes, reviews, or tool-based analysis",
		complex: "Architecture design, subtle debugging, cross-cutting refactors, or multi-step planning",
	},
} as const;

export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";

type Tier = (typeof TIERS)[number];
type ThinkingLevel = "low" | "medium" | "high" | "xhigh";

export interface RouterState {
	phase: "planning" | "implementation";
	tier: Tier;
	model: string;
	provider?: string;
	resetEpoch?: number;
}

type RouterRequest = ModelRouteRequest<RouterState>;

interface RouterProfile {
	provider: string;
	id: string;
	name: string;
	complexModel: string;
	execModels: readonly string[];
}

export interface RouterDeps {
	fetchImpl?: typeof fetch;
	getApiKey?: (signal?: AbortSignal, ctx?: ExtensionContext) => Promise<string | undefined>;
	preferredProvider?: string;
	getVertexAccess?: (ctx?: Pick<ExtensionContext, "modelRegistry">) => Promise<VertexAccess | undefined>;
	timeoutMs?: number;
	telemetryPath?: string | null;
	now?: () => number;
}

interface ClassifyResult {
	tier: Tier;
	probs?: Record<Tier, number>;
	classifyMs: number;
	fallback: boolean;
	fallbackReason?: string;
	classifier?: string;
	promptChars?: number;
}

interface TelemetryEvent {
	ts: string;
	event: "route" | "provider_error";
	sessionId?: string;
	profile?: string;
	provider?: string;
	reason?: string;
	phase?: string;
	tier?: Tier;
	probs?: Record<Tier, number>;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	classifyMs?: number;
	classifier?: string;
	fallback?: boolean;
	fallbackReason?: string;
	cachePreserved?: boolean;
	idleMs?: number;
	ttlExpired?: boolean;
	compactionInvalidated?: boolean;
	prevInputTokens?: number;
	prevCacheRead?: number;
	promptChars?: number;
	status?: number;
	retryAfter?: string;
}

// Serialized write queue so JSONL events stay ordered.
let telemetryQueue: Promise<unknown> = Promise.resolve();

function recordTelemetry(deps: RouterDeps, payload: Omit<TelemetryEvent, "ts">) {
	if (deps.telemetryPath === null) return;
	const target = deps.telemetryPath ?? process.env.GEMINI_ROUTER_TELEMETRY_PATH ?? DEFAULT_TELEMETRY_PATH;
	if (!target) return;
	const line = `${JSON.stringify({ ts: new Date().toISOString(), ...payload })}\n`;
	telemetryQueue = telemetryQueue
		.then(() => mkdir(dirname(target), { recursive: true }))
		.then(() => appendFile(target, line, "utf8"))
		.catch(() => undefined);
}

function thinkingLevelFor(state: RouterState | undefined, requestedLevel?: string): ThinkingLevel {
	if (!state) return "low";
	if (state.phase === "implementation") {
		return state.tier === "quick" ? "low" : "high";
	}
	if (state.tier === "quick") return "low";
	if (state.tier === "complex") {
		return requestedLevel === "xhigh" ? "xhigh" : "high";
	}
	return "high";
}

export function orderedProviders(sessionPreferred?: string, envPreferred?: string): string[] {
	const result: string[] = [];
	for (const candidate of [sessionPreferred, envPreferred, ...PROVIDERS]) {
		if (candidate && (PROVIDERS as readonly string[]).includes(candidate) && !result.includes(candidate)) {
			result.push(candidate);
		}
	}
	return result;
}

interface ResolvedModels {
	provider: string;
	complex?: Model<Api>;
	exec?: Model<Api>;
	singleModel?: Model<Api>;
}

function resolveProfileModels(
	ctx: ExtensionContext,
	profile: RouterProfile,
	sessionPreferred?: string,
	envPreferred?: string,
): ResolvedModels {
	const providers = orderedProviders(sessionPreferred, envPreferred);
	let partial: ResolvedModels | undefined;

	for (const provider of providers) {
		const rawComplex = ctx.modelRegistry.find(provider, profile.complexModel);
		const complex = rawComplex && ctx.modelRegistry.hasConfiguredAuth(rawComplex) ? rawComplex : undefined;
		let exec: Model<Api> | undefined;
		for (const candidateId of profile.execModels) {
			const rawExec = ctx.modelRegistry.find(provider, candidateId);
			if (rawExec && ctx.modelRegistry.hasConfiguredAuth(rawExec)) {
				exec = rawExec;
				break;
			}
		}

		if (complex && exec) {
			return { provider, complex, exec };
		}
		if (!partial && (exec || complex)) {
			partial = { provider, complex, exec, singleModel: exec ?? complex };
		}
	}

	if (partial) return partial;
	throw new Error(
		`No Gemini router models (${profile.complexModel} / ${profile.execModels.join(" | ")}) are available for providers: ${providers.join(", ")}`,
	);
}

function messageText(message: Message): string {
	const content = message.content ?? "";
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

const SKILL_BLOCK_RE =
	/^<skill\s+name="([^"]+)"\s+location="[^"]*">\r?\n([\s\S]*?)\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]+))?$/;

function summarizeSkillBody(body: string): string {
	const lines = body
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("References are relative to "));
	const paragraph = lines.find((line) => !line.startsWith("#") && line !== "---");
	const chosen = paragraph ?? lines.find((line) => line.startsWith("#"))?.replace(/^#+\s*/, "") ?? "";
	return chosen.slice(0, 220);
}

export function sanitizeSkillInvocation(text: string): string {
	const trimmed = text.trim();
	const match = trimmed.match(SKILL_BLOCK_RE);
	if (!match) return text;
	const name = match[1].trim();
	const body = match[2] ?? "";
	const args = match[3]?.trim() ?? "";
	if (args) return `[skill: ${name}]\n${args}`;
	const summary = summarizeSkillBody(body);
	return summary ? `[skill: ${name}] ${summary}` : `[skill: ${name}]`;
}

export function recentUserText(messages: readonly Message[]): string {
	const [current = "", previous = ""] = messages
		.filter((message) => message.role === "user")
		.slice(-2)
		.reverse()
		.map((message) => sanitizeSkillInvocation(messageText(message)));
	if (!current.trim()) return "";
	const prompt = current.slice(0, 16_000);
	const prefix = "\n\nPrevious user message (context only):\n";
	const remaining = Math.min(2_000, 16_000 - prompt.length - prefix.length);
	return previous.trim() && remaining > 0 ? prompt + prefix + previous.slice(0, remaining) : prompt;
}

async function readKeyFile(path: string): Promise<string | undefined> {
	try {
		const key = (await readFile(path, "utf8")).trim();
		return key || undefined;
	} catch {
		return undefined;
	}
}

export async function resolveDecisionsApiKey(options?: {
	decisionsKeyFile?: string;
	geminiKeyFile?: string;
	ctx?: Pick<ExtensionContext, "modelRegistry">;
}): Promise<string | undefined> {
	const dedicatedEnv = process.env.GEMINI_DECISIONS_API_KEY?.trim();
	if (dedicatedEnv) return dedicatedEnv;

	const decisionsFileKey = await readKeyFile(options?.decisionsKeyFile ?? DECISIONS_KEY_FILE);
	if (decisionsFileKey) return decisionsFileKey;

	const sharedEnv = process.env.GEMINI_API_KEY?.trim();
	if (sharedEnv) return sharedEnv;

	const geminiFileKey = await readKeyFile(options?.geminiKeyFile ?? GEMINI_API_KEY_FILE);
	if (geminiFileKey) return geminiFileKey;

	// Supports users who authenticated via `/login google` (stored in auth.json rather than env).
	try {
		const registry = options?.ctx?.modelRegistry as
			| { getApiKeyForProvider?: (provider: string) => Promise<string | undefined> }
			| undefined;
		const storedGoogleKey = (await registry?.getApiKeyForProvider?.("google"))?.trim();
		if (storedGoogleKey) return storedGoogleKey;
	} catch {
		// Ignore credential lookup errors and fall back cleanly.
	}

	return undefined;
}

/** Endpoint, model, headers and tier thresholds used for one classification request. */
interface DecisionTarget {
	url: string;
	model: string;
	headers: Record<string, string>;
	thresholds: TierThresholds;
}

export interface VertexAccess {
	project: string;
	location?: string;
	token: string;
	/** Billing project header, only needed with user credentials. */
	quotaProject?: string;
}

interface AdcFile {
	type?: string;
	client_email?: string;
	private_key?: string;
	private_key_id?: string;
	client_id?: string;
	client_secret?: string;
	refresh_token?: string;
	quota_project_id?: string;
}

const vertexTokens = new Map<string, { token: string; expiresAt: number }>();
const pendingVertexTokens = new Map<string, Promise<string>>();

function adcTokenRequest(adc: AdcFile): URLSearchParams | undefined {
	if (adc.type === "authorized_user" && adc.client_id && adc.client_secret && adc.refresh_token) {
		return new URLSearchParams({
			grant_type: "refresh_token",
			client_id: adc.client_id,
			client_secret: adc.client_secret,
			refresh_token: adc.refresh_token,
		});
	}
	if (adc.type === "service_account" && adc.client_email && adc.private_key) {
		const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const iat = Math.floor(Date.now() / 1000);
		const header = { alg: "RS256", typ: "JWT", ...(adc.private_key_id ? { kid: adc.private_key_id } : {}) };
		const claims = {
			iss: adc.client_email,
			scope: "https://www.googleapis.com/auth/cloud-platform",
			aud: GOOGLE_TOKEN_URL,
			iat,
			exp: iat + 3600,
		};
		const unsigned = `${encode(header)}.${encode(claims)}`;
		const signature = createSign("RSA-SHA256").update(unsigned).sign(adc.private_key, "base64url");
		return new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion: `${unsigned}.${signature}`,
		});
	}
	return undefined;
}

/**
 * Resolves the project, location and access token Pi's `google-vertex` provider uses through ADC.
 * Returns undefined when Vertex is not configured with ADC (e.g. a Vertex API key), so the caller
 * can use the Gemini Developer API; throws when ADC is configured but the token cannot be issued.
 */
export async function resolveVertexAccess(
	ctx?: Pick<ExtensionContext, "modelRegistry">,
	fetchImpl: typeof fetch = fetch,
): Promise<VertexAccess | undefined> {
	const registry = ctx?.modelRegistry as
		| {
				getProviderAuth?: (
					provider: string,
				) => Promise<{ auth?: { apiKey?: string }; env?: Record<string, string | undefined> } | undefined>;
		  }
		| undefined;
	const resolved = await registry?.getProviderAuth?.("google-vertex");
	const apiKey = resolved?.auth?.apiKey;
	if (apiKey && apiKey !== "gcp-vertex-credentials") return undefined;

	const env = (name: string) => (resolved?.env?.[name] ?? process.env[name])?.trim() || undefined;
	const project = env("GOOGLE_CLOUD_PROJECT") ?? env("GCLOUD_PROJECT");
	if (!project) return undefined;

	const adcPath = env("GOOGLE_APPLICATION_CREDENTIALS") ?? DEFAULT_ADC_FILE;
	let raw: string;
	try {
		raw = await readFile(adcPath, "utf8");
	} catch {
		return undefined;
	}
	const adc = JSON.parse(raw) as AdcFile;
	const access = (token: string): VertexAccess => ({
		project,
		location: env("GOOGLE_CLOUD_LOCATION"),
		token,
		...(adc.type === "authorized_user" ? { quotaProject: adc.quota_project_id ?? project } : {}),
	});

	// Keyed by file content, so a rotated key or a new login never reuses the previous token.
	const cacheKey = createHash("sha256").update(raw).digest("hex");
	const cached = vertexTokens.get(cacheKey);
	if (cached && cached.expiresAt > Date.now()) return access(cached.token);

	let pending = pendingVertexTokens.get(cacheKey);
	if (!pending) {
		const body = adcTokenRequest(adc);
		if (!body) return undefined;
		pending = (async () => {
			const res = await fetchImpl(GOOGLE_TOKEN_URL, {
				method: "POST",
				redirect: "error",
				body,
				signal: AbortSignal.timeout(CLASSIFY_TIMEOUT_MS),
			});
			if (!res.ok) throw new Error(`token_http_${res.status}`);
			const data = (await res.json()) as { access_token?: string; expires_in?: number };
			if (!data.access_token) throw new Error("token_missing");
			vertexTokens.set(cacheKey, {
				token: data.access_token,
				expiresAt: Date.now() + Math.max(0, (data.expires_in ?? 3600) - 300) * 1000,
			});
			return data.access_token;
		})().finally(() => pendingVertexTokens.delete(cacheKey));
		pendingVertexTokens.set(cacheKey, pending);
	}
	return access(await pending);
}

function vertexTarget(access: VertexAccess): DecisionTarget {
	// The Decisions API is served on `global` and on the `us` / `eu` multi-regions only.
	const location = access.location === "us" || access.location === "eu" ? access.location : "global";
	const host = location === "global" ? "aiplatform.googleapis.com" : `aiplatform.${location}.rep.googleapis.com`;
	return {
		url: `https://${host}/v1beta1/projects/${encodeURIComponent(access.project)}/locations/${location}/decisions`,
		model: VERTEX_DECISION_MODEL,
		headers: {
			authorization: `Bearer ${access.token}`,
			...(access.quotaProject ? { "x-goog-user-project": access.quotaProject } : {}),
		},
		thresholds: VERTEX_THRESHOLDS,
	};
}

export function parseDecisionAnswer(
	answer: unknown,
	thresholds: TierThresholds = DEVELOPER_THRESHOLDS,
): { tier: Tier; probs: Record<Tier, number> } | undefined {
	if (!answer || typeof answer !== "object") return undefined;
	const record = answer as { type?: unknown; probabilities?: Record<string, unknown> };
	if (record.type !== "choice" || !record.probabilities) return undefined;

	const probs = record.probabilities;
	let sum = 0;
	for (const tier of TIERS) {
		const val = probs[tier];
		if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) return undefined;
		sum += val;
	}
	if (Math.abs(sum - 1) > 0.02) return undefined;

	const cleanProbs: Record<Tier, number> = {
		quick: Number((probs.quick as number).toFixed(4)),
		standard: Number((probs.standard as number).toFixed(4)),
		complex: Number((probs.complex as number).toFixed(4)),
	};
	const tier: Tier =
		(probs.complex as number) >= thresholds.complex
			? "complex"
			: (probs.quick as number) >= thresholds.quick
				? "quick"
				: "standard";
	return { tier, probs: cleanProbs };
}

export function tierFromProbabilities(answer: unknown): Tier | undefined {
	return parseDecisionAnswer(answer)?.tier;
}

function editedThisTurn(messages: readonly Message[]): boolean {
	const lastUser = messages.findLastIndex((message) => message.role === "user");
	if (lastUser === -1) return false;
	return messages
		.slice(lastUser + 1)
		.some(
			(message) =>
				message.role === "toolResult" &&
				((EDIT_TOOLS.has(message.toolName) && !message.isError) ||
					message.nestedCalls?.calls.some((call) => EDIT_TOOLS.has(call.name) && call.status === "ok")),
		);
}

export async function classifyPrompt(
	request: Pick<RouterRequest, "messages" | "signal">,
	deps: RouterDeps = {},
	ctx?: Pick<ExtensionContext, "modelRegistry">,
	provider?: string,
): Promise<ClassifyResult> {
	const t0 = Date.now();
	let classifier = GEMINI_DECISION_MODEL;
	const fail = (fallbackReason: string, classifyMs = Date.now() - t0, withModel = true): ClassifyResult => ({
		tier: "standard",
		classifyMs,
		fallback: true,
		fallbackReason,
		...(withModel ? { classifier } : {}),
	});

	const prompt = recentUserText(request.messages);
	if (!prompt) return fail("empty_prompt", 0, false);
	const promptChars = prompt.length;

	const fetchImpl = deps.fetchImpl ?? fetch;
	const timeoutMs = deps.timeoutMs ?? CLASSIFY_TIMEOUT_MS;

	const throwIfAborted = () => {
		if (request.signal?.aborted) {
			throw request.signal.reason ?? new DOMException("Aborted", "AbortError");
		}
	};

	let timeoutSignal = AbortSignal.timeout(timeoutMs);
	let target: DecisionTarget | undefined;
	if (provider === "google-vertex") {
		try {
			const access = await (deps.getVertexAccess ?? resolveVertexAccess)(ctx);
			if (access) target = vertexTarget(access);
		} catch {
			// ADC is configured but failed: stay on Vertex instead of sending the prompt elsewhere.
			throwIfAborted();
			classifier = VERTEX_DECISION_MODEL;
			return fail("vertex_auth");
		}
		throwIfAborted();
	}
	if (!target) {
		const apiKey = deps.getApiKey
			? await deps.getApiKey(request.signal, ctx as ExtensionContext | undefined)
			: await resolveDecisionsApiKey({ ctx });
		throwIfAborted();
		if (!apiKey) return fail("no_api_key");
		target = {
			url: GEMINI_DECISIONS_URL,
			model: GEMINI_DECISION_MODEL,
			headers: { "x-goog-api-key": apiKey },
			thresholds: DEVELOPER_THRESHOLDS,
		};
		timeoutSignal = AbortSignal.timeout(timeoutMs);
	}
	classifier = target.model;
	const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

	try {
		const res = await fetchImpl(target.url, {
			method: "POST",
			redirect: "error",
			signal,
			headers: {
				"content-type": "application/json",
				...target.headers,
			},
			body: JSON.stringify({
				model: target.model,
				input: JSON.stringify({ prompt }),
				questions: { complexity: COMPLEXITY_QUESTION },
			}),
		});
		const classifyMs = Date.now() - t0;

		if (request.signal?.aborted) {
			throw request.signal.reason ?? new Error("aborted");
		}
		if (!res.ok) return fail(`http_${res.status}`, classifyMs);

		const data = (await res.json()) as { answers?: { complexity?: unknown } };
		const parsed = parseDecisionAnswer(data.answers?.complexity, target.thresholds);
		if (!parsed) return fail("unparseable", classifyMs);

		return {
			tier: parsed.tier,
			probs: parsed.probs,
			classifyMs,
			fallback: false,
			classifier,
			promptChars,
		};
	} catch (error) {
		if (request.signal?.aborted) throw error;
		return fail(timeoutSignal.aborted ? "timeout" : "error");
	}
}

function currentResetEpoch(ctx: ExtensionContext): number {
	let epoch = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== ROUTER_RESET_ENTRY_TYPE) continue;
		const val = (entry.data as { epoch?: unknown } | undefined)?.epoch;
		if (typeof val === "number" && Number.isInteger(val) && val > epoch) epoch = val;
	}
	return epoch;
}

function withResetEpoch(state: RouterState, epoch: number): RouterState {
	return epoch > 0 ? { ...state, resetEpoch: epoch } : state;
}

function formatLastClassifyStatus(last: ClassifyResult | undefined): string {
	if (!last) return "not classified yet";
	const name = last.classifier ?? GEMINI_DECISION_MODEL;
	if (last.fallback) {
		const reason = last.fallbackReason ?? "fallback";
		return `${name} fallback (${reason}, ${last.classifyMs}ms)`;
	}
	return `${name} ok (${last.classifyMs}ms, ${last.tier})`;
}

interface AssistantCacheSignals {
	hasAssistant: boolean;
	lastEndMs?: number;
	inputTokens?: number;
	cacheRead?: number;
}

function latestSuccessfulAssistantSignals(messages: readonly Message[]): AssistantCacheSignals {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as Message & {
			stopReason?: unknown;
			timestamp?: unknown;
			durationMs?: unknown;
			usage?: { input?: unknown; cacheRead?: unknown };
		};
		if (msg.role !== "assistant") continue;
		if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
		const ts = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) && msg.timestamp > 0 ? msg.timestamp : undefined;
		const dur =
			typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > 0 ? msg.durationMs : 0;
		const cacheRead =
			typeof msg.usage?.cacheRead === "number" && Number.isFinite(msg.usage.cacheRead) ? msg.usage.cacheRead : undefined;
		const uncached =
			typeof msg.usage?.input === "number" && Number.isFinite(msg.usage.input) ? msg.usage.input : undefined;
		const inputTokens =
			uncached !== undefined || cacheRead !== undefined ? (uncached ?? 0) + (cacheRead ?? 0) : undefined;
		return {
			hasAssistant: true,
			lastEndMs: ts !== undefined ? ts + dur : undefined,
			inputTokens,
			cacheRead,
		};
	}
	return { hasAssistant: false };
}

function hasCacheInvalidationInBranch(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch() as Array<{
		type?: unknown;
		message?: { role?: unknown; stopReason?: unknown };
	}>;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!entry || typeof entry !== "object") continue;
		if (entry.type === "compaction" || entry.type === "branch_summary") return true;
		if (entry.type === "message" && entry.message?.role === "assistant") {
			if (entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") return false;
		}
	}
	return false;
}

function formatRetryAfter(retryAfter: string): string {
	const trimmed = retryAfter.trim();
	return /^\d+$/.test(trimmed) ? `${trimmed}s` : trimmed;
}

function registerGeminiRouter(
	pi: ExtensionAPI,
	profile: RouterProfile,
	deps: RouterDeps,
	onClassify: (result: ClassifyResult) => void,
	onRoute: (modelId: string, thinkingLevel: ThinkingLevel) => void,
) {
	const complexModelId = profile.complexModel;

	pi.registerVirtualModel<RouterState>({
		provider: profile.provider,
		id: profile.id,
		name: profile.name,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		async route(request, ctx) {
			const { hasAssistant, lastEndMs, inputTokens, cacheRead } = latestSuccessfulAssistantSignals(request.messages);
			const nowMs = deps.now ? deps.now() : Date.now();
			const idleMs = lastEndMs !== undefined && nowMs >= lastEndMs ? nowMs - lastEndMs : undefined;
			const compacted = hasCacheInvalidationInBranch(ctx);
			const neonCacheWarm =
				hasAssistant && !compacted && (idleMs === undefined || idleMs < NEON_CACHE_IDLE_TTL_MS);
			const execCacheWarm =
				hasAssistant && !compacted && (idleMs === undefined || idleMs < EXEC_CACHE_IDLE_TTL_MS);

			const emit = (
				model: Model<Api>,
				state?: RouterState,
				thinkingLevel: ThinkingLevel = thinkingLevelFor(state, request.thinkingLevel),
				extra: Partial<TelemetryEvent> = {},
			): ModelRoute<RouterState> => {
				onRoute(model.id, thinkingLevel);
				const sessionId = ctx.sessionManager.getSessionId?.();
				recordTelemetry(deps, {
					event: "route",
					...(sessionId ? { sessionId } : {}),
					profile: `${profile.provider}/${profile.id}`,
					provider: model.provider,
					reason: request.reason,
					phase: state?.phase ?? (request.reason === "direct" ? "direct" : undefined),
					tier: state?.tier,
					model: model.id,
					thinkingLevel,
					...(idleMs !== undefined ? { idleMs } : {}),
					...(inputTokens !== undefined ? { prevInputTokens: inputTokens } : {}),
					...(cacheRead !== undefined ? { prevCacheRead: cacheRead } : {}),
					...extra,
				});
				return { model, thinkingLevel, state };
			};

			const sessionPreferred = request.state?.provider ?? request.previous?.model?.provider;
			const envPreferred = deps.preferredProvider ?? process.env.GEMINI_ROUTER_PROVIDER?.trim();
			const resolved = resolveProfileModels(ctx, profile, sessionPreferred, envPreferred);

			if (resolved.singleModel) {
				const thinking: ThinkingLevel =
					request.reason === "direct"
						? "low"
						: resolved.singleModel.id === complexModelId && request.thinkingLevel === "xhigh"
							? "xhigh"
							: "high";
				return emit(resolved.singleModel, undefined, thinking);
			}

			const execModel = resolved.exec!;
			const execModelId = execModel.id;
			const complexModel = resolved.complex!;
			const modelIdForTier = (tier: Tier) => (tier === "complex" ? complexModelId : execModelId);
			const modelForId = (id: string) => (id === complexModelId ? complexModel : execModel);

			if (request.reason === "direct") return emit(execModel, undefined, "low");

			const epoch = currentResetEpoch(ctx);
			const state = request.state;
			const resetRequested = epoch > (state?.resetEpoch ?? 0);
			const validState =
				!resetRequested &&
				state &&
				(state.phase === "implementation"
					? state.model === execModelId
					: state.phase === "planning" && modelIdForTier(state.tier) === state.model);

			const plan = (tier: Tier, extra?: Partial<TelemetryEvent>) => {
				const model = modelIdForTier(tier);
				const next = withResetEpoch({ phase: "planning", tier, model, provider: resolved.provider }, epoch);
				return emit(modelForId(model), next, undefined, extra);
			};
			const classify = async () => {
				const result = await classifyPrompt(request, deps, ctx, resolved.provider);
				onClassify(result);
				const { tier, probs, classifyMs, classifier, fallback, fallbackReason, promptChars } = result;
				return {
					tier,
					meta: {
						classifyMs,
						classifier,
						fallback,
						fallbackReason,
						...(probs ? { probs } : {}),
						...(promptChars !== undefined ? { promptChars } : {}),
					},
				};
			};

			const stickyThinking = (modelId: string, desired: ThinkingLevel): ThinkingLevel => {
				const prevThinking = request.previous?.thinkingLevel as ThinkingLevel | undefined;
				if (
					!resetRequested &&
					prevThinking &&
					prevThinking !== desired &&
					request.previous?.model?.id === modelId &&
					(PROVIDERS as readonly string[]).includes(request.previous.model.provider) &&
					!(modelId === execModelId && prevThinking === "low" && desired === "high")
				) {
					return prevThinking;
				}
				return desired;
			};

			if (!validState) {
				const prev = request.previous?.model;
				const sameProvider = Boolean(prev && (PROVIDERS as readonly string[]).includes(prev.provider));
				if (!resetRequested && sameProvider && prev!.id === complexModelId && neonCacheWarm) {
					const next = withResetEpoch(
						{ phase: "planning", tier: "complex", model: complexModelId, provider: resolved.provider },
						epoch,
					);
					const activeLevel = thinkingLevelFor(next, request.thinkingLevel);
					const level =
						request.reason === "user" && request.previous?.thinkingLevel === "xhigh" && activeLevel !== "xhigh"
							? activeLevel
							: stickyThinking(complexModelId, activeLevel);
					return emit(complexModel, next, level, level !== activeLevel ? { cachePreserved: true } : {});
				}
				const { tier, meta } = await classify();
				const coldMeta =
					!resetRequested && sameProvider && prev!.id === complexModelId && !neonCacheWarm && hasAssistant
						? { ...meta, ...(compacted ? { compactionInvalidated: true } : { ttlExpired: true }) }
						: meta;
				const prevExecWarmHigh =
					!resetRequested &&
					sameProvider &&
					prev!.id === execModelId &&
					request.previous?.thinkingLevel === "high" &&
					execCacheWarm;
				if (tier === "quick" && prevExecWarmHigh) {
					return plan("standard", { ...coldMeta, cachePreserved: true });
				}
				return plan(tier, coldMeta);
			}

			if (request.reason === "retry") {
				return emit(
					modelForId(state.model),
					request.state,
					stickyThinking(state.model, thinkingLevelFor(state, request.thinkingLevel)),
				);
			}

			if (request.reason === "user") {
				if (state.model !== execModelId) {
					if (!neonCacheWarm) {
						const { tier, meta } = await classify();
						return plan(tier, {
							...meta,
							...(hasAssistant ? (compacted ? { compactionInvalidated: true } : { ttlExpired: true }) : {}),
						});
					}
					const activeLevel = thinkingLevelFor(state, request.thinkingLevel);
					// Respect explicit opt-in (`xhigh`) or explicit step-down from `xhigh` back to `high`.
					const level =
						activeLevel === "xhigh" || request.previous?.thinkingLevel === "xhigh"
							? activeLevel
							: stickyThinking(state.model, activeLevel);
					return emit(
						complexModel,
						request.state,
						level,
						level !== activeLevel ? { cachePreserved: true } : {},
					);
				}
				const { tier, meta } = await classify();
				// Gemini 4 / Helium KV cache is keyed by (model, thinking_level): keep the exec model warm at
				// `high` on quick follow-ups instead of dropping to `low` and invalidating the prefix.
				const keepWarmHigh = tier === "quick" && state.tier !== "quick" && execCacheWarm;
				const effectiveTier: Tier = keepWarmHigh ? "standard" : tier;
				const extra = keepWarmHigh
					? { ...meta, cachePreserved: true }
					: tier === "quick" && state.tier !== "quick" && !execCacheWarm && hasAssistant
						? { ...meta, ...(compacted ? { compactionInvalidated: true } : { ttlExpired: true }) }
						: meta;
				if (
					state.phase === "planning" &&
					state.tier === effectiveTier &&
					state.model === modelIdForTier(effectiveTier) &&
					state.provider === resolved.provider &&
					(state.resetEpoch ?? 0) === epoch
				) {
					return emit(modelForId(state.model), request.state, undefined, extra);
				}
				return plan(effectiveTier, extra);
			}

			if (state.phase === "planning" && state.model !== execModelId && editedThisTurn(request.messages)) {
				const nextState: RouterState = {
					phase: "implementation",
					tier: state.tier,
					model: execModelId,
					provider: resolved.provider,
				};
				return emit(execModel, withResetEpoch(nextState, epoch));
			}

			return emit(
				modelForId(state.model),
				request.state,
				stickyThinking(state.model, thinkingLevelFor(state, request.thinkingLevel)),
			);
		},
	});
}

const AUTO_CONFIG = {
	id: "auto",
	name: "Auto Gemini (Neon -> Helium)",
	complexModel: NEON,
	execModels: EXEC_MODELS,
} as const;

const GOOGLE_THINKING_LEVELS: Record<ThinkingLevel, string> = {
	low: "LOW",
	medium: "MEDIUM",
	high: "HIGH",
	xhigh: "XHIGH",
};

/**
 * Workaround for `@earendil-works/pi-ai` v1.10.0 on `google-vertex` and `google`:
 * `usesGoogleThinkingLevel()` requires a numeric Gemini version (`gemini-3` / `gemini-4`),
 * so `gemini-helium` falls through to `thinkingBudget: -1`, which Vertex AI and Gemini API
 * reject with HTTP 400. Rewrites `thinkingBudget` to `thinkingLevel` until `pi-ai` sends
 * `thinkingLevel` natively (a no-op once `thinkingLevel` is already present).
 */
export function ensureGeminiThinkingLevel(payload: unknown, thinkingLevel: ThinkingLevel = "high"): unknown {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as { model?: unknown; config?: unknown };
	if (typeof record.model !== "string" || !GEMINI_THINKING_LEVEL_ONLY_MODEL_RE.test(record.model.trim())) {
		return undefined;
	}
	if (!record.config || typeof record.config !== "object") return undefined;
	const config = record.config as { thinkingConfig?: unknown };
	if (!config.thinkingConfig || typeof config.thinkingConfig !== "object") return undefined;
	const tc = config.thinkingConfig as Record<string, unknown>;
	if (tc.thinkingLevel !== undefined || tc.thinkingBudget === undefined) return undefined;

	const { thinkingBudget: _dropped, ...restTc } = tc;
	return {
		...record,
		config: {
			...config,
			thinkingConfig: {
				...restTc,
				thinkingLevel: GOOGLE_THINKING_LEVELS[thinkingLevel] ?? "HIGH",
			},
		},
	};
}

function isGeminiThoughtSignatureModel(modelId: unknown): boolean {
	return typeof modelId === "string" && GEMINI_THOUGHT_SIGNATURE_MODEL_RE.test(modelId.trim());
}

/**
 * Workaround for `google-vertex` and `google` (`google-generative-ai`) in `@earendil-works/pi-ai`:
 * when switching between Gemini 3+/4+/Helium models in the same conversation (e.g. neon -> helium
 * after edit/write), `pi-ai` strips `thoughtSignature` from prior `functionCall` parts, causing
 * HTTP 400. `google-ai-ultra` (`google-interactions`) uses `input` instead of `contents` and
 * handles this natively, so it passes through untouched.
 */
export function ensureGeminiThoughtSignatures(payload: unknown): unknown {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as { model?: unknown; contents?: unknown };
	if (!isGeminiThoughtSignatureModel(record.model) || !Array.isArray(record.contents)) {
		return undefined;
	}

	let changed = false;
	const nextContents = record.contents.map((content) => {
		if (!content || typeof content !== "object") return content;
		const entry = content as { role?: unknown; parts?: unknown };
		if (entry.role !== "model" || !Array.isArray(entry.parts)) return content;

		const parts = entry.parts as Array<Record<string, unknown> | null | undefined>;
		const firstFcIdx = parts.findIndex((part) =>
			Boolean(part && typeof part === "object" && "functionCall" in part && part.functionCall),
		);
		if (firstFcIdx === -1) return content;

		const hasSignature = parts.some(
			(part) =>
				Boolean(part && typeof part === "object" && "functionCall" in part && part.functionCall) &&
				typeof part?.thoughtSignature === "string" &&
				part.thoughtSignature.length > 0,
		);
		if (hasSignature) return content;

		changed = true;
		const nextParts = parts.map((part, idx) =>
			idx === firstFcIdx ? { ...part, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR } : part,
		);
		return { ...entry, parts: nextParts };
	});

	return changed ? { ...record, contents: nextContents } : undefined;
}

function lastAssistantModel(ctx: ExtensionContext): string | undefined {
	for (const entry of ctx.sessionManager.getBranch().toReversed()) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			return `${entry.message.provider}/${entry.message.model}`;
		}
	}
	return undefined;
}

export function registerRouterExtension(pi: ExtensionAPI, deps: RouterDeps = {}) {
	let lastClassify: ClassifyResult | undefined;
	let lastRouted: { modelId: string; thinkingLevel: ThinkingLevel } | undefined;
	let hasErrorStatus = false;

	registerGeminiRouter(
		pi,
		{ ...AUTO_CONFIG, provider: "gemini-router" },
		deps,
		(result) => {
			lastClassify = result;
		},
		(modelId, thinkingLevel) => {
			lastRouted = { modelId, thinkingLevel };
		},
	);

	// Issue the Vertex token ahead of the first prompt so it does not add to classification latency.
	pi.on("session_start", (_event, ctx) => {
		if (deps.prewarm === false || ctx.model?.provider !== "gemini-router") return;
		void (deps.getVertexAccess ?? resolveVertexAccess)(ctx).catch(() => undefined);
	});
	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.provider !== "gemini-router" && !lastRouted) return undefined;
		const payloadModel =
			event.payload && typeof event.payload === "object" ? (event.payload as { model?: unknown }).model : undefined;
		const routedLevel = lastRouted && lastRouted.modelId === payloadModel ? lastRouted.thinkingLevel : undefined;
		const withThinking = ensureGeminiThinkingLevel(event.payload, routedLevel);
		const withSigs = ensureGeminiThoughtSignatures(withThinking ?? event.payload);
		return withSigs ?? withThinking;
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model?.provider !== "gemini-router") return;
		if (event.status >= 400) {
			const retryAfter = event.headers["retry-after"];
			const sessionId = ctx.sessionManager?.getSessionId?.();
			recordTelemetry(deps, {
				event: "provider_error",
				...(sessionId ? { sessionId } : {}),
				profile: `${ctx.model.provider}/${ctx.model.id}`,
				status: event.status,
				...(retryAfter ? { retryAfter } : {}),
			});
			if (ctx.hasUI) {
				const suffix = retryAfter ? ` (retry-after: ${formatRetryAfter(retryAfter)})` : "";
				ctx.ui.setStatus("gemini-router", `HTTP ${event.status}${suffix}`);
				hasErrorStatus = true;
			}
			return;
		}
		if (ctx.hasUI && hasErrorStatus) {
			ctx.ui.setStatus("gemini-router", undefined);
			hasErrorStatus = false;
		}
	});

	// `google-vertex` and `google` only invoke `after_provider_response` on error retries,
	// so clear any active error status once a turn succeeds.
	pi.on("message_end", (event, ctx) => {
		if (!hasErrorStatus || ctx.model?.provider !== "gemini-router") return;
		const msg = event.message as { role?: unknown; stopReason?: unknown };
		if (msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
			if (ctx.hasUI) ctx.ui.setStatus("gemini-router", undefined);
			hasErrorStatus = false;
		}
	});

	pi.registerCommand("router", {
		description: "Control Gemini router: /router reset | /router status",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "reset", label: "reset — return to planning to re-classify the next turn" },
				{ value: "status", label: "status — show selected virtual model, classifier, and last physical model" },
			].filter((item) => item.value.startsWith(prefix.trim().toLowerCase()));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase() || "status";
			if (sub === "reset") {
				const nextEpoch = currentResetEpoch(ctx) + 1;
				pi.appendEntry(ROUTER_RESET_ENTRY_TYPE, { epoch: nextEpoch });
				ctx.ui.notify(
					`Router reset to planning (reset #${nextEpoch}): the next turn will re-classify.`,
					"info",
				);
				return;
			}
			if (sub === "status") {
				const selected = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
				const physical = lastAssistantModel(ctx) ?? "no turns yet";
				const resets = currentResetEpoch(ctx);
				ctx.ui.notify(
					`Router: ${selected} | last physical: ${physical} | classifier: ${formatLastClassifyStatus(lastClassify)} | resets: ${resets}`,
					"info",
				);
				return;
			}
			ctx.ui.notify("Usage: /router reset | /router status", "warning");
		},
	});
}

export default function (pi: ExtensionAPI) {
	registerRouterExtension(pi);
}
