const test = require("node:test");
const assert = require("node:assert/strict");
const {
  studioModel,
  verifyOllama,
  discover,
  transcribe,
} = require("../app/local-services");

const ok = (data) => ({ ok: true, json: async () => data });
const wav = "data:audio/wav;base64,UklGRg==";

test("studioModel and verifyOllama reject JSON null and non-array metadata cleanly", async () => {
  await assert.rejects(
    studioModel(async () => ok(null)),
    /MonstarX Studio/,
  );
  await assert.rejects(
    studioModel(async () => ok({ data: "bad" })),
    /MonstarX Studio/,
  );
  await assert.rejects(
    verifyOllama("qwen3-vl:2b", async () => ok(null)),
    /vision support/,
  );
  await assert.rejects(
    verifyOllama("qwen3-vl:2b", async () => ok({ capabilities: "vision" })),
    /vision support/,
  );
});

test("discover skips null or malformed Ollama model entries instead of failing discovery", async () => {
  const result = await discover(
    "ollama",
    async () =>
      ok({
        models: [
          null,
          { name: 123 },
          { name: "qwen3-vl:2b-instruct" },
          { name: "remote-tag", remote_host: "https://example.com" },
        ],
      }),
    false,
  );
  assert.equal(result.error, "");
  assert.deepEqual(result.models, ["qwen3-vl:2b-instruct"]);

  const nonArray = await discover(
    "ollama",
    async () => ok({ models: "bad" }),
    false,
  );
  assert.deepEqual(nonArray.models, []);
  assert.match(nonArray.error, /Install a local vision model/);
});

test("transcribe reports clean errors on JSON null and non-JSON 200 responses", async () => {
  await assert.rejects(
    transcribe(wav, async () => ok(null), new AbortController().signal, "en"),
    /Missing local transcript/,
  );
  await assert.rejects(
    transcribe(
      wav,
      async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      }),
      new AbortController().signal,
      "en",
    ),
    /Local speech recognition failed/,
  );
});

test("transcribe explains a Whisper timeout instead of the abort message", async () => {
  const timedOut = async () => {
    throw new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError",
    );
  };
  await assert.rejects(
    transcribe(wav, timedOut, new AbortController().signal, "en"),
    /Local Whisper took more than 30 seconds/,
  );
});

test("Whisper can time out while reading the response body", async () => {
  const request = async () => ({
    ok: true,
    async json() {
      throw new DOMException("deadline", "TimeoutError");
    },
  });
  await assert.rejects(
    transcribe(wav, request, new AbortController().signal, "en"),
    /Local Whisper took more than 30 seconds/,
  );
});

test("an expired Whisper request cannot return a command even when the body resolves", async (t) => {
  const original = AbortSignal.timeout;
  let deadline;
  t.mock.method(AbortSignal, "timeout", (ms) =>
    ms === 30000 ? deadline.signal : original(ms),
  );
  for (const phase of ["headers", "body"]) {
    deadline = new AbortController();
    const expire = () =>
      deadline.abort(new DOMException("deadline", "TimeoutError"));
    let reads = 0;
    const request = async () => {
      if (phase === "headers") expire();
      return {
        ok: true,
        async json() {
          reads++;
          if (phase === "body") expire();
          return { text: "Scroll down." };
        },
      };
    };
    await assert.rejects(
      transcribe(wav, request, new AbortController().signal, "en"),
      /Local Whisper took more than 30 seconds/,
    );
    assert.equal(reads, phase === "headers" ? 0 : 1);
  }
});

test("transcribe keeps the original error when the caller cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  const timedOut = new DOMException(
    "The operation was aborted due to timeout",
    "TimeoutError",
  );
  await assert.rejects(
    transcribe(
      wav,
      async () => {
        throw timedOut;
      },
      controller.signal,
      "en",
    ),
    (error) => error === timedOut,
  );
});

test("the English hint has no commands in it and never affects another language", async () => {
  const { LocalCommands } = require("../app/commands");
  const hints = {};
  for (const language of ["en", "en-GB", "auto", "es"])
    await transcribe(
      wav,
      async (_, { body }) => {
        hints[language] = body.get("prompt");
        return ok({ text: "Scroll down" });
      },
      new AbortController().signal,
      language,
    );
  assert.match(hints.en, /tab, window/);
  // Without this word "Run workflow daily report" becomes one made-up name.
  assert.match(hints.en, /workflow/);
  assert.equal(hints.auto, null);
  assert.equal(hints.es, null);
  const commands = new LocalCommands();
  for (const noun of [hints.en, ...hints.en.split(/[,.] ?/)].filter(Boolean))
    assert.equal(commands.match(noun, "en"), undefined, noun);
  assert.equal(
    await transcribe(
      wav,
      async () => ok({ text: hints.en }),
      new AbortController().signal,
      "en",
    ),
    "",
  );
});

test("a remote speech server answers transcribe, ready and the preview estimate", async (t) => {
  const { RemoteAsr } = require("../app/asr");
  const {
    useRemoteAsr,
    ready,
    canPreviewSpeech,
  } = require("../app/local-services");
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ text: " Scroll down. " }),
    };
  };
  const asr = new RemoteAsr({
    baseUrl: "http://192.168.50.100:8000",
    model: "qwen3-asr-1.7b",
    request,
  });
  useRemoteAsr(asr);
  t.after(() => useRemoteAsr(null));
  assert.equal(
    await transcribe(wav, fetch, new AbortController().signal, "en"),
    "Scroll down",
  );
  assert.equal(
    calls[0].url,
    "http://192.168.50.100:8000/v1/audio/transcriptions",
  );
  assert.equal(calls[0].init.body.get("model"), "qwen3-asr-1.7b");
  await ready("whisper", fetch);
  assert.equal(calls.length, 2, "ready probes the remote server");
  assert.equal(typeof asr.inferenceMs, "number");
  assert.equal(canPreviewSpeech(asr.inferenceMs + 1000), true);
  assert.equal(canPreviewSpeech(0), false);
});

test("a remote speech server never falls back to a packaged Whisper", async (t) => {
  const { RemoteAsr, AsrUnavailable } = require("../app/asr");
  const {
    useRemoteAsr,
    usePackagedWhisper,
    ready,
  } = require("../app/local-services");
  let packaged = 0;
  usePackagedWhisper({
    incomplete: false,
    inferenceMs: 1,
    start: async () => {
      packaged++;
      return "http://127.0.0.1:1/secret";
    },
  });
  useRemoteAsr(
    new RemoteAsr({
      baseUrl: "http://192.168.50.100:8000",
      model: "qwen3-asr-1.7b",
      request: async () => {
        throw TypeError("fetch failed");
      },
    }),
  );
  t.after(() => {
    useRemoteAsr(null);
    usePackagedWhisper(null);
  });
  await assert.rejects(
    () => transcribe(wav, fetch, new AbortController().signal, "en"),
    AsrUnavailable,
  );
  await assert.rejects(() => ready("whisper", fetch), AsrUnavailable);
  assert.equal(packaged, 0);
});

test("without a remote server the local Whisper path is untouched", async () => {
  const { useRemoteAsr } = require("../app/local-services");
  useRemoteAsr(null);
  let seen;
  const text = await transcribe(
    wav,
    async (url, init) => {
      seen = { url, init };
      return ok({ text: "Scroll down" });
    },
    new AbortController().signal,
    "en",
  );
  assert.equal(text, "Scroll down");
  assert.match(seen.url, /^http:\/\/127\.0\.0\.1:\d+\/inference$/);
});
