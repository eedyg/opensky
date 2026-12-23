const test = require("node:test");
const assert = require("node:assert/strict");
const { wave } = require("../app/speech");
const {
  RemoteAsr,
  AsrUnavailable,
  asrLanguage,
  asrBaseUrl,
  asrEndpoint,
  isAsrUrl,
  isAsrModel,
} = require("../app/asr");

const clip = wave(Buffer.alloc(3200), 16000);
const key = "sk-secret-value";

const json = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});
// Records every call and answers with whatever the test needs.
function recorder(answer) {
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    return answer
      ? answer(url, init, calls.length)
      : json({ text: " Stop listening. " });
  };
  return { request, calls };
}
const server = (options = {}) =>
  new RemoteAsr({
    baseUrl: "http://192.168.50.100:8000",
    model: "qwen3-asr-1.7b",
    request: recorder().request,
    ...options,
  });
const field = (init, name) => init.body.get(name);

test("a base URL may be https anywhere and http only on this computer or a private network", () => {
  for (const value of [
    "http://192.168.50.100:8000",
    "http://127.0.0.1:8000",
    "http://localhost:8178",
    "http://10.0.0.7:8000",
    "http://172.16.3.9:8000",
    "http://nas.local:8000",
    "https://asr.example.com",
    "https://asr.example.com/gateway",
  ])
    assert.equal(asrBaseUrl(value), value.replace(/\/+$/, ""), value);
  for (const value of [
    "http://asr.example.com",
    "http://8.8.8.8:8000",
    "http://192.169.50.100:8000",
  ])
    assert.throws(() => asrBaseUrl(value), /https/, value);
});

test("a pasted transcriptions path is stored as a base and the route is added back once", () => {
  assert.equal(
    asrBaseUrl("http://192.168.50.100:8000/v1/audio/transcriptions"),
    "http://192.168.50.100:8000",
  );
  assert.equal(
    asrBaseUrl("http://192.168.50.100:8000/v1/audio/transcriptions/"),
    "http://192.168.50.100:8000",
  );
  assert.equal(
    asrEndpoint("http://192.168.50.100:8000"),
    "http://192.168.50.100:8000/v1/audio/transcriptions",
  );
  assert.equal(
    asrEndpoint("http://192.168.50.100:8000/v1"),
    "http://192.168.50.100:8000/v1/audio/transcriptions",
  );
  assert.equal(
    asrEndpoint("https://asr.example.com/gateway"),
    "https://asr.example.com/gateway/v1/audio/transcriptions",
  );
});

test("a base URL refuses credentials, a query, a fragment and other schemes", () => {
  for (const value of [
    "https://user:pass@asr.example.com",
    "https://asr.example.com?token=1",
    "https://asr.example.com#top",
    "ftp://asr.example.com",
    "asr.example.com",
    "",
    "   ",
    null,
    undefined,
    42,
  ])
    assert.throws(() => asrBaseUrl(value), Error, String(value));
});

test("isAsrUrl and isAsrModel answer without throwing", () => {
  assert.equal(isAsrUrl("http://192.168.50.100:8000"), true);
  assert.equal(isAsrUrl("http://asr.example.com"), false);
  assert.equal(isAsrUrl(undefined), false);
  assert.equal(isAsrModel("qwen3-asr-1.7b"), true);
  assert.equal(isAsrModel("  qwen3-asr-1.7b  "), true);
  assert.equal(isAsrModel(""), false);
  assert.equal(isAsrModel("   "), false);
  assert.equal(isAsrModel("qwen3\u0000asr"), false);
  assert.equal(isAsrModel("m".repeat(257)), false);
  assert.equal(isAsrModel(null), false);
  assert.equal(isAsrModel(7), false);
});

test("a language the server knows is sent and any other one is left out", () => {
  for (const [value, token] of [
    ["en", "en"],
    ["zh", "zh"],
    ["zh-Hans", "zh"],
    ["zh-Hant", "zh"],
    ["pt-BR", "pt"],
    ["pt-PT", "pt"],
    ["fil", "fil"],
    ["yue", "yue"],
    ["ja", "ja"],
  ])
    assert.equal(asrLanguage(value), token, value);
  for (const value of [
    "auto",
    "he",
    "uk",
    "sk",
    "no",
    "sr-Latn",
    "",
    undefined,
    null,
  ])
    assert.equal(asrLanguage(value), undefined, String(value));
});

test("a request carries the file and the model, and nothing Whisper-specific", async () => {
  const { request, calls } = recorder();
  const asr = server({ request });
  await asr.transcribe(clip, undefined, "en");
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, "http://192.168.50.100:8000/v1/audio/transcriptions");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.body instanceof FormData);
  assert.equal(field(init, "model"), "qwen3-asr-1.7b");
  assert.equal(field(init, "response_format"), "json");
  for (const name of ["audio_ctx", "translate", "prompt", "temperature"])
    assert.equal(field(init, name), null, name);
  const file = field(init, "file");
  assert.equal(file.name, "command.wav");
  assert.equal(file.type, "audio/wav");
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.toString("latin1", 0, 4), "RIFF");
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.length, 44 + 3200);
});

test("the language field is sent only when the server knows it", async () => {
  for (const [language, sent] of [
    ["en", "en"],
    ["zh-Hans", "zh"],
    ["auto", null],
    ["he", null],
  ]) {
    const { request, calls } = recorder();
    await server({ request }).transcribe(clip, undefined, language);
    assert.equal(field(calls[0].init, "language"), sent, language);
  }
});

test("a key becomes a bearer header and appears nowhere else", async () => {
  const plain = recorder();
  await server({ request: plain.request }).transcribe(clip, undefined, "en");
  assert.equal(plain.calls[0].init.headers?.Authorization, undefined);

  const keyed = recorder();
  await server({ request: keyed.request, key }).transcribe(
    clip,
    undefined,
    "en",
  );
  assert.equal(keyed.calls[0].init.headers.Authorization, "Bearer " + key);
  assert.equal(
    JSON.stringify(
      [...keyed.calls[0].init.body.entries()].map(([name]) => name),
    ).includes(key),
    false,
  );
});

test("a transcript is cleaned and a silent or made-up answer stays empty", async () => {
  for (const [answer, expected] of [
    [{ text: " Scroll down. " }, "Scroll down"],
    [{ text: "Stop listening." }, "Stop listening"],
    [{ text: "" }, ""],
    [{ text: "   " }, ""],
    [{ text: "[BLANK_AUDIO]" }, ""],
    [{ text: "Thank you." }, ""],
  ]) {
    const { request } = recorder(() => json(answer));
    assert.equal(
      await server({ request }).transcribe(clip, undefined, "en"),
      expected,
      JSON.stringify(answer),
    );
  }
});

test("every failure says why, stays an AsrUnavailable and never leaks the key", async () => {
  const cases = [
    {
      name: "connection refused",
      answer: () => Promise.reject(TypeError("fetch failed")),
      match: /Cannot reach/,
      values: /192\.168\.50\.100:8000/,
    },
    {
      name: "model not served",
      answer: () =>
        json(
          {
            error: {
              message:
                "no model 'qwen3-asr-9b' is served here (serving: minicpm5-2b-iq8r, qwen3-asr-1.7b)",
            },
          },
          404,
        ),
      match: /qwen3-asr-1\.7b/,
      values: /minicpm5-2b-iq8r/,
      model: "qwen3-asr-9b",
    },
    {
      name: "key refused",
      answer: () => json({ error: { message: "invalid api key" } }, 401),
      match: /refused the key/,
      values: /invalid api key/,
    },
    {
      name: "forbidden",
      answer: () => json({ error: { message: "forbidden" } }, 403),
      match: /refused the key/,
      values: /forbidden/,
    },
    {
      name: "server error",
      answer: () => json({ error: { message: "boom" } }, 500),
      match: /unexpected answer/,
      values: /500/,
    },
    {
      name: "broken body",
      answer: () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw SyntaxError("Unexpected token");
        },
      }),
      match: /unexpected answer/,
      values: /./,
    },
    {
      name: "missing text",
      answer: () => json({ usage: { total_tokens: 3 } }),
      match: /unexpected answer/,
      values: /./,
    },
  ];
  for (const item of cases) {
    const asr = server({
      request: recorder(item.answer).request,
      key,
      ...(item.model ? { model: item.model } : {}),
    });
    const error = await asr.transcribe(clip, undefined, "en").then(
      () => null,
      (e) => e,
    );
    assert.ok(error instanceof AsrUnavailable, item.name);
    assert.match(error.message, item.match, item.name);
    assert.match(error.message, item.values, item.name);
    assert.equal(error.message.includes(key), false, item.name);
    assert.equal(
      JSON.stringify(error.values ?? {}).includes(key),
      false,
      item.name,
    );
  }
});

test("a timeout is a timeout and a cancelled request stays cancelled", async () => {
  const stalled = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), {
        once: true,
      });
    });
  const slow = await server({ request: stalled, timeout: 20 })
    .transcribe(clip, undefined, "en")
    .then(
      () => null,
      (e) => e,
    );
  assert.ok(slow instanceof AsrUnavailable);
  assert.match(slow.message, /took more than/);

  const controller = new AbortController();
  const cancelled = server({ request: stalled, timeout: 5000 })
    .transcribe(clip, controller.signal, "en")
    .then(
      () => null,
      (e) => e,
    );
  controller.abort();
  const error = await cancelled;
  assert.equal(error instanceof AsrUnavailable, false);
  assert.equal(error.name, "AbortError");
});

test("ready proves the route with one second of silence and remembers how long it took", async () => {
  const { request, calls } = recorder(() => json({ text: "" }));
  const asr = server({ request });
  await asr.ready();
  assert.equal(calls.length, 1);
  const bytes = Buffer.from(await field(calls[0].init, "file").arrayBuffer());
  assert.equal(bytes.length, 44 + 32000);
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(
    bytes.subarray(44).every((byte) => byte === 0),
    true,
  );
  assert.equal(typeof asr.inferenceMs, "number");
  assert.ok(asr.inferenceMs >= 0);
  await asr.ready();
  assert.equal(calls.length, 1, "a second ready must not probe again");
});

test("a failed probe is never remembered as ready", async () => {
  let attempt = 0;
  const { request, calls } = recorder(() =>
    ++attempt === 1
      ? json(
          { error: { message: "no model 'qwen3-asr-1.7b' is served here" } },
          404,
        )
      : json({ text: "" }),
  );
  const asr = server({ request });
  await assert.rejects(() => asr.ready(), AsrUnavailable);
  await asr.ready();
  assert.equal(calls.length, 2);
});

test("transcribe measures how long the server took", async () => {
  const { request } = recorder(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return json({ text: "Scroll down" });
  });
  const asr = server({ request });
  assert.equal(await asr.transcribe(clip, undefined, "en"), "Scroll down");
  assert.ok(asr.inferenceMs >= 10);
});

test("an unusable address or model is refused before any request", () => {
  assert.throws(
    () => new RemoteAsr({ baseUrl: "http://asr.example.com", model: "m" }),
    /https/,
  );
  assert.throws(
    () => new RemoteAsr({ baseUrl: "http://127.0.0.1:8000", model: "" }),
    Error,
  );
  assert.throws(
    () => new RemoteAsr({ baseUrl: "http://127.0.0.1:8000" }),
    Error,
  );
});
