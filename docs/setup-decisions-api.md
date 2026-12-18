# Setting Up the Gemini Decisions API Key (Free Tier, Ultra Credits, or Vertex AI)

`pi-gemini-router` uses [`gemini-decision-2`](https://aistudio.google.com/docs/models/gemini-decision-2) (`POST https://generativelanguage.googleapis.com/v1beta/decisions`) to classify request complexity (`quick`, `standard`, `complex`) before picking `gemini-4-neon` or `gemini-helium` (falling back to `gemini-4-hydrogen`).

> **Using `google-vertex` with ADC?** You can skip this page: the router classifies with `gemini-decision-2` on Vertex AI using your Google Cloud credentials.

If you run Pi models through your **Google AI Ultra** subscription (`/login google-ai-ultra`) or a **Vertex AI API key**, the router uses the Gemini Developer API, which requires an API key from Google AI Studio.

---

## 1. Pricing & Terms at a Glance

| Tier | Cost (`gemini-decision-2`) | Data Terms | When to use |
|---|---|---|---|
| **Free Tier** | **$0** (0 output tokens) | [Unpaid Services terms](https://ai.google.dev/gemini-api/terms#unpaid-services) (prompts may be logged/used to improve Google products) | Personal coding on Google AI Ultra (which also uses Unpaid Services terms in 3P tools) |
| **Paid Tier** | **$0.10 / 1M input tokens**, **$0 output** | [Paid Services terms](https://ai.google.dev/gemini-api/terms#paid-services) (prompts are not used to train/improve Google products) | Commercial/confidential repos, Vertex AI setups, or higher rate limits |

### Example Paid Tier cost math
Because `pi-gemini-router` sends only your current prompt (plus up to 2,000 chars of your previous prompt) and `gemini-decision-2` produces **0 output tokens**:
- **1,000 routed turns** averaging 1,200 input tokens = 1.2M input tokens = **$0.12**.
- **500 routed turns/day for 30 days** (15,000 turns/month) at 1,200 input tokens = 18M input tokens = **$1.80/month**.

---

## 2. Using Your Monthly API Credits from Google AI Pro / Ultra

According to Google's official [Google AI plans](https://aistudio.google.com/docs/google-ai-plans) and [Google Developer Program](https://developers.google.com/program/plans-and-pricing) documentation, personal subscriptions include monthly Google Cloud / Gemini API credits:

| Plan | Monthly Cloud / API Credits | Validity per Grant |
|---|---|---|
| **Google AI Pro** ($19.99/mo) | **$10 / month** | 12 months |
| **Google AI Ultra 5x** (20 TB) | **$40 / month** | 12 months |
| **Google AI Ultra 20x** (30 TB) | **$100 / month** | 12 months |

### How to claim them in Google AI Studio
1. Sign in to [Google AI Studio](https://aistudio.google.com/) with the **primary subscriber's personal `@gmail.com` account** (shared Google Family members and Google Workspace accounts are not eligible for these credits).
2. Click **Claim monthly credits** (or **Redeem**) in the left menu.
3. Select or create a project (e.g. a dedicated personal project like `pi-decisions-api`) and click **Set up billing**.
   - **Prepay note:** If you create a new Prepay Cloud Billing account, Google requires a **$5 minimum initial Prepay deposit**. Google draws from your promotional monthly credits first before touching the $5 deposit, and promotional credits pause if your paid balance drops to $0.
4. Enable **Auto-apply future Google Developer Program credits to this billing account**.
5. Create an API key under **API Keys** for that project.
6. Set a **Monthly spend cap** under **Spend** (`https://aistudio.google.com/spend`) as a safety guardrail (note: invoiced/offline billing accounts do not support AI Studio spend caps).

---

## 3. Configuring the Key for `pi-gemini-router`

Store your key in **`~/.config/pi/gemini-decisions-api-key`** or export **`GEMINI_DECISIONS_API_KEY`**:

```bash
mkdir -p ~/.config/pi
printf '%s\n' 'AIza...' > ~/.config/pi/gemini-decisions-api-key
chmod 600 ~/.config/pi/gemini-decisions-api-key
```

Resolution order in `pi-gemini-router`:
1. `GEMINI_DECISIONS_API_KEY` (environment variable)
2. `~/.config/pi/gemini-decisions-api-key`
3. `GEMINI_API_KEY` (environment variable)
4. `~/.config/pi/gemini-api-key`
5. Stored `/login google` credential in Pi (`auth.json`)

Keeping the Decisions key in `GEMINI_DECISIONS_API_KEY` (or `~/.config/pi/gemini-decisions-api-key`) ensures that `google-ai-ultra` or `google-vertex` users do not accidentally expose `GEMINI_API_KEY` to Pi's built-in `google` pay-as-you-go provider.

> **Fallback behavior:** If no key is found or the endpoint is unreachable/times out (>4 s), `pi-gemini-router` safely falls back to `standard` (`gemini-helium` or `gemini-4-hydrogen`, `high`) without interrupting your session. You can verify the classifier state at any time with `/router status`.
