# Plan: Qwen3-ASR as a speech source (Opensky client)

Our branch: `feat/qwen3-asr-lan` (local only, based on `main` @ `bb8256c`).
Scope: **the Opensky client only.** The ASR server is an external dependency we
never start, stop, probe through its admin API or configure.

## 1. Decisions already made (grill)

| # | Decision | Choice |
| --- | --- | --- |
| Q1 | How the source is enabled | **B** — Settings UI: choose the speech source |
| Q2 | Backend failure | **A** — explicit failure, no fallback to Whisper |
| Q3 | Languages | **A** — map known codes, omit `language` otherwise (server auto-detects). Priority: `zh`, `en` |
| Q4 | Partial previews | **A** — keep whole-clip re-transcription; only swap the `recognize` implementation |
| Q5 | Address and auth | **B** — any `https` host; `http` only on loopback/private networks; optional API key |

## 2. What exists today (verified by reading the code)

- One speech entry point: `app/local-services.js`
  - `transcribe(wav, request, signal, language, tr)` → multipart POST to
    whisper.cpp `POST /inference` at `http://127.0.0.1:<port>` (port only, from
    `OPENSKY_WHISPER_PORT`).
  - `ready("whisper", request, signal)` → packaged server start, or
    `GET /health` → `{status:"ok"}`.
  - `canPreviewSpeech(ms)` → uses `packaged.inferenceMs`.
  - `usePackagedWhisper(server)` → module-level current backend.
- Call sites that must keep working unchanged:
  `app/codex.js:262`, `app/vercel.js:38` (`WhisperGateway`), `app/local-vision.js:162`,
  `app/main.js:641` (`Answer`), `app/main.js:4024` (setup voice trial).
- Language gate `whisperLanguage(config.language)` in `app/main.js:624`
  (`canHearAnswer`), `:3285` (`startListening`), `:961` (setup `listen`).
- Failure UI: `app/main.js:3317` catches `WhisperUnavailable` only, and shows
  "Voice couldn't start" with **Type instead** / **Try again**.
- Settings: `app/options.js` `setOption()` is a per-setting validator whitelist;
  `app/main.js` `change()` writes `preferences.json` and calls `stop()` for
  session-shaping settings; `settings()` builds the renderer's `prefs`.
- URL policy already implemented: `app/gateway-url.js`
  (`normalizeBaseUrl`, `isLoopback`, `isPrivateHost`) — exactly the Q5 rule.
- Secrets: `app/providers.js` `readKey()` / `saveConfig()` encrypt with Electron
  `safeStorage` into a config slot; the custom slot binds the secret to its base URL.
- `app/speech.js` is the voice state machine. Its contract is narrow:
  `recognize(audioDataUrl, signal) → text`. **We do not change it.**

### Measured facts about our endpoint

`POST http://192.168.50.100:8000/v1/audio/transcriptions`, multipart, no auth:

| Request | Result |
| --- | --- |
| `file` + `model=qwen3-asr-1.7b` | `200 {"text":"Stop listening.","usage":{…}}`, ~176 ms for 1.8 s |
| no `model` | `400 … serves several models (minicpm5-2b-iq8r, qwen3-asr-1.7b); name one with 'model'` |
| `language=en` / `zh` | `200`; the hint is soft (English audio + `zh` still returned English) |
| `language=auto` | `400` + list: `ar yue zh cs da nl en fil fi fr de el hi hu id it ja ko mk ms fa pl pt ro ru es sv th tr vi` |
| 24 kHz WAV | `200` |
| 2 s silence | `200 {"text":""}` — no hallucination |
| `response_format=text` | `200`, plain text body |
| `prompt` / `temperature` | accepted (`input_tokens` grows with `prompt`) |
| `stream=true` | SSE `transcript.text.delta` → `transcript.text.done` (not used in v1) |
| wrong model | `404 no model '…' is served here (serving: …)` |
| no `file` | `400 file: the audio file is missing or empty` |
| `GET` on the path | `405` |
| JSON body instead of multipart | `404` (route only matches multipart) |

Gateway `/health` returns `{"status":"ok"}` but does **not** prove the ASR route
works, so it must not be our readiness check.

## 3. Architecture

```
speech.js (unchanged)  ──recognize(audio, signal)──►  local-services.js
                                                          │  current backend
                                        ┌─────────────────┴──────────────────┐
                              packaged Whisper (today)            RemoteAsr (new, app/asr.js)
                              app/whisper.js                       POST {base}/v1/audio/transcriptions
```

`app/asr.js` (new) holds the protocol adapter and pure validators.
`app/local-services.js` gains a second backend, selected the same way the
packaged one is (`usePackagedWhisper` today → `useRemoteAsr` / `clearRemoteAsr`).
Every existing call site keeps calling `ready("whisper")` and `transcribe(...)`.

### 3.1 `app/asr.js` contract

- `asrLanguages` — the closed set above.
- `asrLanguage(code)` → token string, or `undefined` meaning **omit the field**
  (`auto`, and any language outside the set).
- `asrBaseUrl(value)` → normalized base, reusing `normalizeBaseUrl` (https
  anywhere, http only loopback/private, no credentials/query/fragment). A pasted
  `/v1/audio/transcriptions` suffix is stripped so the stored value is a base.
- `asrModel(value)` → string check, same shape as `validModel("custom")`.
- `class RemoteAsr { constructor({ baseUrl, model, key, request = fetch, timeout = 30000 }) }`
  - `ready(signal)` → one silence probe (below), records `inferenceMs`.
  - `transcribe(wav, signal, language, tr)` → text string (same post-processing
    as today: `cleanTranscript`, Whisper-hallucination filter kept as a guard).
  - `inferenceMs` → feeds `canPreviewSpeech`.
- `class AsrUnavailable extends Error` with `text` + `values`, one message per
  cause: unreachable, model not served (carries the server's "serving:" list),
  timeout, non-200, malformed body.

### 3.2 Request shape

`POST {base}/v1/audio/transcriptions`, `multipart/form-data`:

| Field | Value |
| --- | --- |
| `file` | the WAV `speech.js` already builds (16 kHz or 24 kHz both verified), `audio/wav`, `command.wav` |
| `model` | required |
| `language` | only when `asrLanguage()` returns a token |
| `response_format` | `json` |

Not sent in v1: whisper-only fields (`audio_ctx`, `translate`), and `prompt`
(no prompt-echo guard exists on this path). `redirect: "error"`;
`Authorization: Bearer <key>` only when a key is set. Timeout 30 s, combined
with the caller's signal via `AbortSignal.any`.

### 3.3 Readiness probe

`ready()` posts **1 s of 16 kHz silence** and requires `200` with a string
`text`. Reasons: the gateway's `/health` cannot prove the ASR route; the probe
also validates the model name (404 lists what is served) and measures
`inferenceMs` for previews — the same role as the packaged server's `warm()`.
Cost: one tiny request per listening session.

### 3.4 Backend selection and lifetime

`local-services.js`:
- `useRemoteAsr(backend)`, `clearRemoteAsr()`.
- `ready("whisper")` → `remote.ready()` when a remote backend is set.
- `transcribe(...)` → `remote.transcribe(...)` when set.
- `canPreviewSpeech(ms)` → `remote.inferenceMs` when set, else packaged.

`main.js`: build the backend from config at startup and whenever a speech
setting changes; changing any of them calls `stop()` (new session) like
`voice` / `localVoice` / `language` already do.

### 3.5 Languages

`languageCode(value)` → base code → `asrLanguages.has(base) ? base : undefined`.
`zh-Hans` / `zh-Hant` → `zh`, `pt-BR` / `pt-PT` → `pt`, `fil` → `fil`,
`yue` → `yue`; `auto` and everything else → omit.
The `whisperLanguage()` gate in `canHearAnswer`, `startListening` and setup
`listen` applies **only** when the source is Whisper.

### 3.6 Settings and persistence

`app/options.js` gains:
- `speechSource`: `"whisper"` | `"asr"` (default `"whisper"`, so existing
  installations are unaffected).
- `asrUrl`: validated by `asrBaseUrl` (stored normalized).
- `asrModel`: validated by `asrModel`.

The key does **not** go through `setOption`. It gets its own IPC, stored like
the other secrets: `safeStorage`-encrypted config slot bound to `asrUrl` (a
changed URL invalidates it), never returned to the renderer, never logged or
placed in an error message or a child environment.

`settings()` adds `speechSource`, `asrUrl`, `asrModel`, `asrKeySet` (boolean).

### 3.7 UI (DESIGN.md rules apply)

- `Settings → Voice` gets a row that opens a new page: **Speech recognition**
  with `choices` — *On this computer* / *On a speech server*.
- Choosing the server opens a page with address, model, optional key and a
  **Test** button (IPC `asrTest` → success or the same explicit reason).
- "Who hears you" copy changes when the source is the server: your voice is
  sent to `<host>` to become text.
- Order of work: draw `settings-speech` and `settings-speech-server` (including
  the failure state) in `design/prototype.html` → `npm run design` →
  `npm run design:screens -- settings-speech settings-speech-server` → **show
  the screenshots to the user** → then implement in `app/settings.js` using only
  `app/ui.js` builders, `app/ui.css` and `app/tokens.css`.
- Never edit generated files (`app/tokens.css`, `design/SCREENS.md`), never
  raise `design/legacy.json`, never loosen `test/design.test.js`.

### 3.8 Security

- Address policy from `gateway-url.normalizeBaseUrl`; redirects refused.
- No cloud fallback, no silent backend switch (Q2).
- Key: `safeStorage`, bound to the URL, out of logs, errors and child envs.
- UI states the destination before any audio leaves.
- `SECURITY.md` "what leaves your computer" gains the new destination;
  `PRODUCT.md` gains the feature and its rules, in the same change.

## 4. Failure matrix (Q2: explicit, no fallback)

| Situation | Behaviour | What the person sees |
| --- | --- | --- |
| Source is `asr`, no URL/model saved | Voice won't start | "Choose a speech server in Settings → Voice." |
| Unreachable / connection refused | Voice won't start | "Cannot reach <host>. Check the address and that the server is running." + Type instead / Try again |
| Model not served (404) | Voice won't start | "This server doesn't serve <model>. It serves: …" |
| Timeout (30 s) | Request fails | "The speech server took more than 30 seconds." |
| Non-200 / malformed body | Request fails | "The speech server returned an unexpected answer." |
| Key rejected (401/403) | Voice won't start | "The speech server refused the key." |
| Probe OK, later request fails | Session ends with the reason | same messages, no switch to Whisper |

## 5. Tests (TDD: red first)

New `test/asr.test.js`:
1. `asrBaseUrl`: https public OK; http loopback/private OK; http public
   rejected; credentials, query, fragment rejected; pasted transcriptions path
   normalized.
2. `asrLanguage`: `en`/`zh-Hans`/`zh-Hant`/`pt-BR`/`fil`/`yue` mapped; `he`,
   `uk`, `auto` → omitted.
3. Request shape: multipart contains `file` + `model` (+ `language` only when
   mapped), no `audio_ctx` / `translate` / `prompt`; `Authorization` only with
   a key; `redirect: "error"`; abort and timeout propagate.
4. Response: `text` string returned and cleaned; silence → `""`; missing `text`
   → error.
5. Error classes: refused connection, 404 model (message carries the served
   list), 401/403, timeout, non-200, malformed JSON — each distinguishable, and
   none leaks the key.
6. `ready()`: silence probe passes, sets `inferenceMs`; probe failures raise
   `AsrUnavailable`.

Extended:
- `test/local-services.test.js`: dispatch to the remote backend; packaged path
  unchanged.
- options coverage for the three new settings (reject wrong types/values).
- Regression, untouched: `test/whisper.test.js`, `test/early-transcription.test.js`,
  `test/setup-voice.test.js`, `test/local.test.js`, `test/design.test.js`.

Gates: `node --test test/asr.test.js …` → `npm run check` (Prettier + full
`node --test`) → `npm run smoke` for renderer/IPC changes (headless Linux:
`xvfb-run -a npm run smoke`). Fake drivers and synthetic audio only; no live
microphone, no real key, no screen sharing.

## 6. Steps (each one revertible)

1. This plan, confirmed.
2. Prototype screens + screenshots, confirmed by the user.
3. `test/asr.test.js` (red) → `app/asr.js` (green).
4. `local-services.js` dispatch + tests.
5. `options.js` + `main.js` wiring (backend lifetime, language gate, error UI,
   key IPC) + tests.
6. `settings.js` pages + strings + design checks.
7. `PRODUCT.md`, `SECURITY.md`, `docs/local.md` updates.
8. Full `npm run check` + smoke; report results, untested platforms, risks.

## 7. Open risks

- The probe costs one small request per session; acceptable, and it is what
  makes failure explicit at start instead of mid-sentence.
- A public `https` endpoint means voice leaves the network (Q5). The UI must say
  so; nothing else may change silently.
- `prompt` hints are not sent in v1, so short-command accuracy relies on the
  model alone. Easy follow-up if needed.
- Streaming (`stream=true`) stays out of v1; `recognize()` keeps its signature,
  so it can be swapped later without touching `speech.js`.

## 8. Acceptance

- Settings → Voice can switch between *On this computer* and *On a speech
  server*; the server option works against
  `http://192.168.50.100:8000` with `qwen3-asr-1.7b` for `zh` and `en`.
- With the server selected, an unreachable or misconfigured server never falls
  back to Whisper and always says why.
- Whisper installations behave exactly as before when the source is
  *On this computer*.
- `npm run check` green; new tests cover every row of the failure matrix.
