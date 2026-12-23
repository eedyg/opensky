const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");

const source = readFileSync(require.resolve("../app/settings"), "utf8");

// settings.js draws with the builders from ui.js. Here they return plain
// descriptions, so a page can be read without a browser.
function screen(prefs, start, invoke = () => ({})) {
  const calls = [];
  const problems = [];
  const panel = {
    classList: { toggle() {}, remove() {} },
    addEventListener() {},
    contains: () => true,
    append(node) {
      problems.push(node);
    },
    querySelector: () => null,
    replaceChildren() {},
    hidden: true,
    scrollTop: 0,
  };
  const ui = {
    panel,
    window: { addEventListener() {} },
    document: { activeElement: null },
    $: () => panel,
    input: { focus() {}, lang: "" },
    refresh() {},
    closeSheet() {},
    setPlatform() {},
    setUiLanguage() {},
    fail: assert.fail,
    // Mirrors ui.js: handlers and the value of a field become properties.
    h: (name, props, ...children) => {
      const node = {
        kind: "node",
        name,
        props: props || {},
        children: children.flat().filter((c) => c != null && c !== false),
      };
      for (const [key, value] of Object.entries(node.props)) {
        if (key.startsWith("on") || key === "value") node[key] = value;
      }
      return node;
    },
    btn: (variant, text, onclick) => ({ kind: "btn", variant, text, onclick }),
    two: (...buttons) => ({ kind: "two", buttons }),
    round: (kind, label, name, onclick) => ({ kind: "round", label, onclick }),
    opens: (title, detail, onclick, props) => ({
      kind: "opens",
      title,
      detail,
      onclick,
      props: props || {},
    }),
    row: (title, detail, right, status) => ({
      kind: "row",
      title,
      detail,
      right,
      status,
    }),
    toggles: (title, detail, on, change) => ({
      kind: "toggle",
      title,
      detail,
      on,
      change,
    }),
    choices: (label, list, current, change) => ({
      kind: "choices",
      label,
      list,
      current,
      change,
    }),
    segments: (label, list, current, change) => ({
      kind: "segments",
      label,
      list,
      current,
      change,
    }),
    tip: (text, kind) => ({ kind: "tip", text, warn: kind === "warn" }),
    safe: (text, warn) => ({ kind: "safe", text, warn }),
    caps: () => ({ kind: "caps" }),
    reason: (error) => error.message,
    serviceName: (id) => id,
    tr: (text, values) =>
      text.replace(/\{(\w+)\}/g, (token, name) =>
        Object.hasOwn(values || {}, name) ? String(values[name]) : token,
      ),
    prefs,
    sky: {
      invoke(name, ...args) {
        calls.push({ name, args });
        if (name === "settings") return new Promise(() => {});
        return Promise.resolve(invoke(name, ...args));
      },
      send() {},
    },
  };
  const view = runInNewContext(
    `${source}
      page = ${JSON.stringify(start)};
      let rendered = pages[page]();
      applyPrefs = (next) => {
        Object.assign(prefs, next);
        rendered = pages[page]();
      };
      go = (next) => {
        page = next;
        rendered = pages[page]();
      };
      () => ({
        get nodes() {
          return rendered;
        },
        get page() {
          return page;
        },
        get titles() {
          return titles;
        },
      });`,
    ui,
  )();
  return { view, calls, problems };
}

const base = (extra = {}) => ({
  platform: "linux",
  voice: true,
  hears: "here",
  provider: "deepseek",
  language: "auto",
  languages: [{ id: "en", label: "English", native: "English" }],
  autoListen: false,
  permissions: { input: "allow", screen: "allow", mic: "allow" },
  speechSource: "whisper",
  asrUrl: "",
  asrModel: "",
  asrKeySet: false,
  ...extra,
});

const flat = (nodes) =>
  (Array.isArray(nodes) ? nodes : [nodes])
    .flat(Infinity)
    .filter(Boolean)
    .flatMap((node) =>
      node && typeof node === "object" && node.kind
        ? [node, ...flat(node.children || []), ...flat(node.buttons || [])]
        : [],
    );
const find = (nodes, kind, text) =>
  flat(nodes).find(
    (node) =>
      node.kind === kind &&
      (text === undefined ||
        node.title === text ||
        node.text === text ||
        node.label === text ||
        node.props?.["aria-label"] === text),
  );
const input = (nodes, label) =>
  flat(nodes).find(
    (node) => node.kind === "node" && node.props?.["aria-label"] === label,
  );
// Values built inside the page come from another realm, so compare their shape.
const plain = (value) => JSON.parse(JSON.stringify(value));
// The page asks for its settings once on load; that is not a save.
const lastSave = (calls) =>
  plain(calls.filter((call) => call.name !== "settings").at(-1));
const saved = (prefs) => (name, setting, value) => ({
  ...prefs,
  [setting]: value,
});

test("the Voice page offers this computer first and a speech server second", () => {
  const { view } = screen(base(), "voice");
  const choice = find(view.nodes, "choices", "Where speech becomes text");
  assert.ok(choice, "the page has a choice list for the speech source");
  assert.deepStrictEqual(plain(choice.list.map((option) => option.value)), [
    "whisper",
    "asr",
  ]);
  assert.equal(choice.list[0].title, "On this computer");
  assert.equal(choice.list[0].badge, "Suggested");
  assert.equal(choice.list[1].title, "On a speech server");
  assert.equal(choice.current, "whisper");
  assert.equal(find(view.nodes, "opens", "Speech server"), undefined);
});

test("choosing a speech server saves it, and the page then says where the voice goes", async () => {
  const prefs = base();
  const { view, calls } = screen(prefs, "voice", saved(prefs));
  await find(view.nodes, "choices", "Where speech becomes text").change("asr");
  assert.deepStrictEqual(plain(calls.at(-1)), {
    name: "set",
    args: ["speechSource", "asr"],
  });

  const opened = screen(
    base({
      speechSource: "asr",
      asrUrl: "http://192.168.50.100:8000",
      asrModel: "qwen3-asr-1.7b",
    }),
    "voice",
  );
  const row = find(opened.view.nodes, "opens", "Speech server");
  assert.ok(row, "a chosen server has a row that opens its page");
  assert.equal(row.props["data-page"], "speech");
  assert.equal(row.detail, "http://192.168.50.100:8000");
  const tip = flat(opened.view.nodes).find((node) => node.kind === "tip");
  assert.match(tip.text, /192\.168\.50\.100:8000/);

  const empty = screen(base({ speechSource: "asr" }), "voice");
  const pending = find(empty.view.nodes, "opens", "Speech server");
  assert.equal(pending.detail, "Not set yet");
  assert.equal(pending.props.warn, true);
});

test("the speech server page keeps the key out of the page and saves each field at once", async () => {
  const prefs = base({
    speechSource: "asr",
    asrUrl: "http://192.168.50.100:8000",
    asrModel: "qwen3-asr-1.7b",
    asrKeySet: true,
  });
  const { view, calls } = screen(prefs, "speech", (name, ...args) =>
    name === "set"
      ? saved(prefs)(name, ...args)
      : name === "asrKey"
        ? { ...prefs, asrKeySet: true }
        : {},
  );
  assert.deepStrictEqual(plain(view.titles.speech), ["Speech server", "voice"]);

  const address = input(view.nodes, "Server address");
  const model = input(view.nodes, "Model name");
  const key = input(view.nodes, "Key, only if your server needs one");
  assert.ok(address && model && key, "the page has all three fields");
  assert.equal(address.value, "http://192.168.50.100:8000");
  assert.equal(model.value, "qwen3-asr-1.7b");
  assert.equal(key.props.type, "password");
  assert.equal(key.value, "", "a saved key is never shown again");
  assert.equal(
    JSON.stringify(view.nodes).includes("sk-"),
    false,
    "no key text reaches the page",
  );

  // Leaving a field as it was saves nothing.
  address.onchange();
  model.onchange();
  await new Promise(setImmediate);
  assert.equal(
    calls.filter((call) => call.name !== "settings").length,
    0,
    "an unchanged field is not saved again",
  );

  address.value = "http://192.168.50.100:8001";
  address.onchange();
  await new Promise(setImmediate);
  assert.deepStrictEqual(lastSave(calls), {
    name: "set",
    args: ["asrUrl", "http://192.168.50.100:8001"],
  });
  model.value = "qwen3-asr-9b";
  model.onchange();
  await new Promise(setImmediate);
  assert.deepStrictEqual(lastSave(calls), {
    name: "set",
    args: ["asrModel", "qwen3-asr-9b"],
  });

  const typed = input(view.nodes, "Key, only if your server needs one");
  typed.value = "sk-1";
  await typed.onchange();
  assert.deepStrictEqual(lastSave(calls), {
    name: "asrKey",
    args: ["sk-1"],
  });
  assert.equal(
    input(view.nodes, "Key, only if your server needs one").value,
    "",
    "the key field is empty again after saving",
  );
});

test("the speech server page names where the voice goes and warns about an unencrypted address", () => {
  const open = screen(
    base({ speechSource: "asr", asrUrl: "http://192.168.50.100:8000" }),
    "speech",
  );
  const line = find(open.view.nodes, "safe");
  assert.match(line.text, /192\.168\.50\.100:8000/);
  assert.equal(line.warn, true);

  const secure = screen(
    base({ speechSource: "asr", asrUrl: "https://asr.example.com" }),
    "speech",
  );
  const https = find(secure.view.nodes, "safe");
  assert.match(https.text, /asr\.example\.com/);
  assert.equal(https.warn, false);
});

test("Test proves the server, and a failure says why and offers the way back", async () => {
  const prefs = base({
    speechSource: "asr",
    asrUrl: "http://192.168.50.100:8000",
    asrModel: "qwen3-asr-1.7b",
  });
  const good = screen(prefs, "speech", (name) =>
    name === "asrTest" ? { ms: 120 } : {},
  );
  await find(good.view.nodes, "btn", "Test").onclick();
  assert.deepStrictEqual(plain(good.calls.at(-1)), {
    name: "asrTest",
    args: [
      {
        url: "http://192.168.50.100:8000",
        model: "qwen3-asr-1.7b",
        key: "",
      },
    ],
  });
  assert.match(JSON.stringify(good.view.nodes), /Ready/);
  assert.equal(find(good.view.nodes, "btn", "Use this computer"), undefined);

  const bad = screen(prefs, "speech", (name) =>
    name === "asrTest"
      ? Promise.reject(
          Error(
            "Cannot reach the speech server at http://192.168.50.100:8000.",
          ),
        )
      : {},
  );
  await find(bad.view.nodes, "btn", "Test").onclick();
  const warning = flat(bad.view.nodes).find(
    (node) => node.kind === "tip" && node.warn,
  );
  assert.match(warning.text, /Cannot reach the speech server/);
  const back = find(bad.view.nodes, "btn", "Use this computer");
  assert.ok(back, "a failure always offers a way back");
  assert.equal(find(bad.view.nodes, "btn", "Test again").variant, "pri");

  await back.onclick();
  assert.deepStrictEqual(plain(bad.calls.at(-1)), {
    name: "set",
    args: ["speechSource", "whisper"],
  });
  assert.equal(bad.view.page, "voice");
});
