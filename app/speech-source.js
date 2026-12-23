const {
  RemoteAsr,
  AsrUnavailable,
  asrBaseUrl,
  isAsrUrl,
  isAsrModel,
} = require("./asr");

// The key of a chosen speech server, encrypted like every other key here.
const slot = "asrKey";

// A chosen speech server recognizes any language itself, so the Whisper
// language list only ever gates the Whisper paths.
const whisperOnly = (config) => config?.speechSource !== "asr";

// Someone chose a speech server but never finished setting it up. Saying so is
// the whole point: nothing may quietly become Whisper instead.
function unconfigured() {
  const fail = async () => {
    throw new AsrUnavailable("Choose a speech server in Settings → Voice.");
  };
  return { ready: fail, transcribe: fail };
}

// The backend for the saved choice: null keeps Whisper, anything else replaces
// it until the choice changes.
function speechBackend(config, { key = "", request = fetch } = {}) {
  if (whisperOnly(config)) return null;
  if (!isAsrUrl(config.asrUrl) || !isAsrModel(config.asrModel))
    return unconfigured();
  return new RemoteAsr({
    baseUrl: asrBaseUrl(config.asrUrl),
    model: config.asrModel,
    key,
    request,
  });
}

// A saved key belongs to one address and is never read for another one.
function readAsrKey(config, storage) {
  const value = config?.[slot];
  if (!value || !isAsrUrl(config.asrUrl) || !storage?.decryptString) return "";
  try {
    const secret = storage.decryptString(Buffer.from(value, "base64"));
    const prefix = asrBaseUrl(config.asrUrl) + "\n";
    return secret.startsWith(prefix) ? secret.slice(prefix.length) : "";
  } catch {
    // A locked or damaged key store is the same as having no key.
    return "";
  }
}

function saveAsrKey(config, key, storage) {
  const next = { ...config };
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) {
    delete next[slot];
    return next;
  }
  if (!isAsrUrl(config.asrUrl))
    throw Error("Enter the speech server address first.");
  if (
    !storage?.isEncryptionAvailable?.() ||
    (typeof storage.getSelectedStorageBackend === "function" &&
      storage.getSelectedStorageBackend() === "basic_text")
  )
    throw Error(
      "Unlock the system key store to save a key for this speech server.",
    );
  next[slot] = storage
    .encryptString(asrBaseUrl(config.asrUrl) + "\n" + trimmed)
    .toString("base64");
  return next;
}

module.exports = { whisperOnly, speechBackend, readAsrKey, saveAsrKey };
