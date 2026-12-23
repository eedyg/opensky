const test = require("node:test");
const assert = require("node:assert/strict");
const { RemoteAsr, AsrUnavailable } = require("../app/asr");
const {
  whisperOnly,
  speechBackend,
  readAsrKey,
  saveAsrKey,
} = require("../app/speech-source");

const url = "http://192.168.50.100:8000";
const config = (extra = {}) => ({
  speechSource: "asr",
  asrUrl: url,
  asrModel: "qwen3-asr-1.7b",
  ...extra,
});
// Stands in for Electron's safeStorage.
const storage = (available = true, backend = "gnome_libsecret") => ({
  isEncryptionAvailable: () => available,
  getSelectedStorageBackend: () => backend,
  encryptString: (text) => Buffer.from("enc:" + text),
  decryptString: (buffer) => buffer.toString("utf8").slice(4),
});

test("only the exact saved source replaces Whisper", () => {
  for (const value of [undefined, null, "whisper", "Asr", "ASR", 1, {}])
    assert.equal(whisperOnly({ speechSource: value }), true, String(value));
  assert.equal(whisperOnly({ speechSource: "asr" }), false);
  assert.equal(whisperOnly(undefined), true);
});

test("Whisper stays the backend until a speech server is chosen", () => {
  assert.equal(speechBackend({}), null);
  assert.equal(speechBackend({ speechSource: "whisper" }), null);
  assert.equal(speechBackend(undefined), null);
});

test("a chosen speech server becomes the backend, with its own request and key", async () => {
  const calls = [];
  const request = async (address, init) => {
    calls.push({ address, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ text: "Scroll down" }),
    };
  };
  const backend = speechBackend(config(), { key: "sk-1", request });
  assert.ok(backend instanceof RemoteAsr);
  assert.equal(backend.model, "qwen3-asr-1.7b");
  assert.equal(backend.endpoint, url + "/v1/audio/transcriptions");
  assert.equal(
    await backend.transcribe("data:audio/wav;base64,UklGRg==", undefined, "en"),
    "Scroll down",
  );
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-1");
});

test("a chosen but unusable speech server fails on its own and never becomes Whisper", async () => {
  for (const broken of [
    { asrUrl: "" },
    { asrUrl: "http://asr.example.com" },
    { asrUrl: "not a url" },
    { asrModel: "" },
    { asrModel: 7 },
    { asrUrl: undefined, asrModel: undefined },
  ]) {
    const backend = speechBackend(config(broken));
    assert.equal(backend instanceof RemoteAsr, false, JSON.stringify(broken));
    await assert.rejects(() => backend.ready(), AsrUnavailable);
    await assert.rejects(
      () =>
        backend.transcribe("data:audio/wav;base64,UklGRg==", undefined, "en"),
      (error) =>
        error instanceof AsrUnavailable &&
        /Choose a speech server/.test(error.message),
    );
  }
});

test("a saved key belongs to its address and is never read for another one", () => {
  const saved = saveAsrKey(config(), " sk-secret ", storage());
  assert.equal(readAsrKey(saved, storage()), "sk-secret");
  assert.equal(
    saved.asrKey.includes("sk-secret"),
    false,
    "the key is not stored in the clear",
  );
  assert.equal(
    readAsrKey({ ...saved, asrUrl: "https://asr.example.com" }, storage()),
    "",
  );
  assert.equal(
    readAsrKey({ ...saved, asrUrl: "http://192.168.50.100:8001" }, storage()),
    "",
  );
  assert.equal(readAsrKey(config(), storage()), "");
  assert.equal(readAsrKey(undefined, storage()), "");
  assert.equal(
    readAsrKey(
      { ...saved, asrKey: Buffer.from("junk").toString("base64") },
      storage(),
    ),
    "",
  );
  assert.equal(
    readAsrKey(saved, {
      decryptString: () => {
        throw Error("locked");
      },
    }),
    "",
  );
});

test("saving a key needs an address and an unlocked key store, and never edits the old config", () => {
  const before = config();
  assert.throws(
    () => saveAsrKey({ speechSource: "asr" }, "sk-1", storage()),
    /address/,
  );
  assert.throws(
    () => saveAsrKey(config(), "sk-1", storage(false)),
    /key store/,
  );
  assert.throws(
    () => saveAsrKey(config(), "sk-1", storage(true, "basic_text")),
    /key store/,
  );
  const saved = saveAsrKey(before, "sk-1", storage());
  assert.equal(before.asrKey, undefined);
  assert.equal(saved.asrUrl, before.asrUrl);
  // An empty key forgets the old one.
  assert.equal(saveAsrKey(saved, "", storage()).asrKey, undefined);
  assert.equal(saveAsrKey(saved, "   ", storage()).asrKey, undefined);
  assert.equal(saveAsrKey(saved, undefined, storage()).asrKey, undefined);
});

test("the backend uses the key that belongs to the saved address", () => {
  const saved = saveAsrKey(config(), "sk-1", storage());
  const calls = [];
  const request = async (address, init) => {
    calls.push(init);
    return { ok: true, status: 200, json: async () => ({ text: "" }) };
  };
  const backend = speechBackend(saved, {
    key: readAsrKey(saved, storage()),
    request,
  });
  assert.equal(backend.key, "sk-1");
  const moved = speechBackend(
    { ...saved, asrUrl: "https://asr.example.com" },
    {
      key: readAsrKey(
        { ...saved, asrUrl: "https://asr.example.com" },
        storage(),
      ),
      request,
    },
  );
  assert.equal(moved.key, "");
});
