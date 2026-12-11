# Discharge Desk AI proxy (Gemini)

This small server holds the Gemini key, so the key never goes into the public GitHub Pages app.
The phone app sends it de-identified text, a photo with the name strip blacked out, or a voice note.
The server gets back a **draft**, and the app checks that draft in code before showing it to the junior resident (JR) to confirm.
The server is shared by Discharge Desk and the Surgery Ward Board. See `../pwa/js/ai.js` and the contract in the project files.

## Before using real patient data
- Use a **paid (billing-enabled)** Gemini project. On the free tier Google may use what you send to improve its products, and human reviewers may read it.
  Paid-tier data isn't used that way (see the Gemini API Additional Terms).
- Get the hospital's approval (DPDP Act / ethics committee) before sending real cases.
  Until then, use demo or de-identified cases only.
- The AI Studio Gemini API does not promise to keep data in India. If the hospital needs data residency, use the
  **Vertex AI** option below. With it, requests go to `asia-south1` (Mumbai) under your Google Cloud project.

## Option A: Cloudflare Workers (free, no card), for testing with a free key
1. Sign up at dash.cloudflare.com.
2. Go to Workers & Pages → Create → Worker. Name it `discharge-ai`, deploy the Hello World example, then click **Edit code**.
3. Replace all the code with [`worker.bundle.js`](worker.bundle.js), then Deploy. You can regenerate this file with `node scripts/bundle_worker.mjs`.
4. Go to Settings → Variables and Secrets and add two **Secrets**: `GEMINI_API_KEY` (from aistudio.google.com/apikey) and `WARD_CODE` (a passphrase for your team).
   You can also add Text variables `GEMINI_TIER=free` and `ALLOWED_ORIGINS=https://osmosis0415-a11y.github.io` (these are the defaults).
5. Open `https://discharge-ai.<your-subdomain>.workers.dev/healthz`. It should show `"configured":true`.

With the CLI instead: `cd proxy && npx wrangler deploy`, then `npx wrangler secret put GEMINI_API_KEY` and `npx wrangler secret put WARD_CODE`.
Cloudflare runs the Worker worldwide, not only in India. Use it for fictional data only, and move to Option B (Vertex in Mumbai) for real patients.

## Option B: Cloud Run (Mumbai), about 10 minutes
You need a Google Cloud project with billing turned on, and the `gcloud` command-line tool (Cloud Shell in the browser has it).

```bash
# 1. Store the key and the ward code as secrets (paste each value when prompted, then press Ctrl-D)
gcloud secrets create gemini-key --data-file=-
gcloud secrets create ward-code  --data-file=-      # any long passphrase you share only with the ward team

# 2. Deploy from this folder
gcloud run deploy discharge-ai --source . --region asia-south1 --allow-unauthenticated \
  --set-secrets GEMINI_API_KEY=gemini-key:latest,WARD_CODE=ward-code:latest \
  --set-env-vars GEMINI_MODEL=gemini-3.8-flash,ALLOWED_ORIGINS=https://osmosis0415-a11y.github.io \
  --max-instances 2 --memory 512Mi
```
Cloud Run prints a URL such as `https://discharge-ai-xxxx.asia-south1.run.app`. In the app, tap **⚙ AI drafting** on the board,
then paste that URL and the ward code. `--allow-unauthenticated` only opens the door. Every call still needs the ward code,
must come from the allowed website, and is limited to 20 calls a minute per phone.

### Vertex AI instead of an API key (data stays in Mumbai)
Turn on the Vertex AI API in the project. Then give the Cloud Run service account the "Vertex AI User" role and deploy with:
`--set-env-vars GEMINI_BACKEND=vertex,VERTEX_PROJECT=<project-id>,VERTEX_REGION=asia-south1,GEMINI_MODEL=<a model offered in asia-south1>`
(leave out the gemini-key secret).

## Free key for testing
A free AI Studio key works as-is. The server reports `tier: free` unless you set `GEMINI_TIER=paid`, and the app then shows
"Free AI key: fictional patients only" on the capture screen. Use only made-up or fully de-identified cases until you switch to a paid key
and the hospital approves.

## Settings
| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | – | AI Studio key (not needed for Vertex) |
| `WARD_CODE` | – | Shared passphrase the app sends in `X-Ward-Code` |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Model ID |
| `GEMINI_TIER` | `free` | Set to `paid` only for a billing-enabled key; hides the fictional-data warning |
| `GEMINI_BACKEND` | `aistudio` | `aistudio` or `vertex` |
| `ALLOWED_ORIGINS` | `https://osmosis0415-a11y.github.io` | Comma-separated websites allowed to call it |
| `RATE_PER_MINUTE` | `20` | Per-IP limit |

The server logs only the route and the size of each request, never what was said or shown.
To rotate the ward code: add a new secret version, redeploy, then update the code on each phone.

## Local test
`WARD_CODE=test GEMINI_API_KEY=... node server.mjs`. The tests use a fake Gemini: `node ../tests/js/ai.test.mjs`.
