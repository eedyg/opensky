const { cleanTranscript } = require("./commands");
const { translate } = require("./i18n");
const { normalizeBaseUrl } = require("./gateway-url");

// The speech server names these languages itself and refuses any other value,
// including "auto". A language outside the set is left out of the request and
// the server decides what it heard.
const languages = new Set(
  `ar yue zh cs da nl en fil fi fr de el hi hu id it ja ko mk ms fa pl pt ro ru
   es sv th tr vi`.split(/\s+/),
);
const limit = 30000;
const model = /^[^\p{Cc}]{1,256}$/u;

// A language the server knows, or undefined to leave the field out.
function asrLanguage(value) {
  if (typeof value !== "string") return undefined;
  const base = value.trim().split("-")[0];
  return languages.has(base) ? base : undefined;
}

// The address people type, kept as a base. It follows the same rule as every
// other server in Opensky: https anywhere, http only on this computer or a
// private network, and never credentials, a query or a fragment.
function asrBaseUrl(value) {
  return normalizeBaseUrl(value)
    .replace(/\/v1\/audio\/transcriptions$/, "")
    .replace(/\/audio\/transcriptions$/, "");
}
function asrEndpoint(base) {
  return base.endsWith("/v1")
    ? base + "/audio/transcriptions"
    : base + "/v1/audio/transcriptions";
}
function isAsrUrl(value) {
  try {
    asrBaseUrl(value);
    return true;
  } catch {
    return false;
  }
}
function isAsrModel(value) {
  return typeof value === "string" && model.test(value.trim());
}

// Everything that can go wrong with a speech server, with a message of its own
// so the bar can say why. The text is a template for the interface language.
class AsrUnavailable extends Error {
  constructor(text, values = {}) {
    super(translate("en", text, values));
    Object.assign(this, { text, values });
  }
}

// A server somebody runs themselves, which answers the OpenAI transcriptions
// route. It is never started or configured from here.
class RemoteAsr {
  constructor({
    baseUrl,
    model: name,
    key = "",
    request = fetch,
    timeout = limit,
  }) {
    this.baseUrl = asrBaseUrl(baseUrl);
    if (!isAsrModel(name))
      throw Error("Enter the speech model name, like qwen3-asr-1.7b.");
    Object.assign(this, {
      model: name.trim(),
      key: typeof key === "string" ? key.trim() : "",
      request,
      limit: timeout,
      endpoint: asrEndpoint(this.baseUrl),
    });
  }

  // One second of silence proves the route, the model and the key before
  // anybody speaks, and tells us how long this server takes.
  async ready(signal) {
    this.probe ??= this.probeOnce(signal).catch((error) => {
      // A failure is never remembered as ready.
      this.probe = null;
      throw error;
    });
    return this.probe;
  }
  async probeOnce(signal) {
    // speech.js builds every clip, so the probe has the shape of a real
    // request. It is required here because speech.js needs local-services.js,
    // which is what selects this backend.
    const { wave } = require("./speech");
    const started = performance.now();
    await this.post(wave(Buffer.alloc(32000), 16000), undefined, signal);
    this.inferenceMs = performance.now() - started;
  }

  async transcribe(wav, signal, language) {
    const started = performance.now();
    const text = await this.post(wav, language, signal);
    this.inferenceMs = performance.now() - started;
    return text;
  }

  async post(wav, language, signal) {
    const audio = Buffer.from(wav.split(",")[1], "base64");
    const form = new FormData();
    form.append(
      "file",
      new Blob([audio], { type: "audio/wav" }),
      "command.wav",
    );
    // This server can hold several models, so it always needs the name.
    form.append("model", this.model);
    const token = asrLanguage(language);
    if (token) form.append("language", token);
    form.append("response_format", "json");
    const deadline = AbortSignal.timeout(this.limit);
    const requestSignal = signal
      ? AbortSignal.any([signal, deadline])
      : deadline;
    const init = {
      method: "POST",
      body: form,
      redirect: "error",
      signal: requestSignal,
      ...(this.key && { headers: { Authorization: "Bearer " + this.key } }),
    };
    let res;
    try {
      res = await this.request(this.endpoint, init);
    } catch (error) {
      // The person cancelled, so this is not the server's failure to report.
      if (signal?.aborted) throw error;
      if (requestSignal.aborted || error?.name === "TimeoutError")
        throw this.timedOut();
      throw new AsrUnavailable(
        "Cannot reach the speech server at {url}. Check the address and that the server is running.",
        { url: this.baseUrl },
      );
    }
    if (!res.ok) throw this.refusal(res.status, await this.detail(res));
    let data;
    try {
      data = await res.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (requestSignal.aborted) throw this.timedOut();
      throw new AsrUnavailable(
        "The speech server returned an unexpected answer.",
      );
    }
    if (signal?.aborted) throw signal.reason;
    if (typeof data?.text !== "string")
      throw new AsrUnavailable(
        "The speech server returned an unexpected answer.",
      );
    return this.clean(data.text, language);
  }

  clean(text, language) {
    const trimmed = cleanTranscript(text, language);
    // Whisper invents words for a clip that is only the room. This server
    // answers with nothing instead, and the guard costs nothing.
    return /^(?:\[.*\]|\(.*\)|♪.*|you|thank you|thanks for watching)$/i.test(
      trimmed,
    )
      ? ""
      : trimmed;
  }

  timedOut() {
    return new AsrUnavailable(
      "The speech server took more than {seconds} seconds.",
      { seconds: this.limit / 1000 },
    );
  }
  // What the server said about its refusal, as plain text for the bar. It is
  // somebody else's text: keep it short, on one line and free of our key.
  async detail(res) {
    const message = await res
      .json()
      .then((data) => data?.error?.message)
      .catch(() => "");
    if (typeof message !== "string") return "";
    const text = message
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return text.slice(0, 200).split(this.key).join("");
  }
  refusal(status, detail) {
    const values = { model: this.model, status, ...(detail && { detail }) };
    const withDetail = (text) => (detail ? text + " {detail}" : text);
    if (status === 404)
      return new AsrUnavailable(
        withDetail("This speech server doesn’t serve {model}."),
        values,
      );
    if (status === 401 || status === 403)
      return new AsrUnavailable(
        withDetail("The speech server refused the key."),
        values,
      );
    return new AsrUnavailable(
      withDetail("The speech server returned an unexpected answer ({status})."),
      values,
    );
  }
}

module.exports = {
  RemoteAsr,
  AsrUnavailable,
  asrLanguage,
  asrBaseUrl,
  asrEndpoint,
  isAsrUrl,
  isAsrModel,
};
