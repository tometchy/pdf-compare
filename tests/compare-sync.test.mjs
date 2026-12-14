import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { createHighlightStore } from "../docs/highlight-store.mjs";
import { runInContext, createContext } from "node:vm";

const html = readFileSync(new URL("../docs/compare.html", import.meta.url), "utf8");
const inlineScript = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
assert.ok(inlineScript, "The compare page must contain its application script");
// Execute the actual application with its real highlight store and a stub PDF renderer.
// Empty .document results keep PDF rendering outside these synchronization tests.
const applicationScript = inlineScript.replace(
  /^\s*import \{ createHighlightStore \} from "\.\/highlight-store\.mjs";$/m, ""
).replace(
  /^\s*import \* as pdfjsLib from "\.\/vendor\/pdfjs\/pdf\.min\.mjs";$/m,
  "const pdfjsLib = { GlobalWorkerOptions: {} };"
);
const prefix = "pdf-comparison:";
const configuration = {
  [`${prefix}sync:owner`]: "test-owner",
  [`${prefix}sync:repository`]: "test-highlights",
  [`${prefix}sync:path`]: "highlights.json",
  [`${prefix}sync:token`]: "fake-test-token",
  [`${prefix}sync:mode`]: "write"
};

class MockElement {
  listeners = new Map();
  children = new Map();
  dataset = {};
  elements = {};
  classList = { toggle() {}, remove() {}, contains() { return false; } };

  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }

  removeEventListener(type, callback) {
    this.listeners.get(type)?.delete(callback);
  }

  dispatchEvent(event) {
    for (const callback of this.listeners.get(event.type) || []) callback(event);
    return !event.defaultPrevented;
  }

  async emit(type, event = {}) {
    for (const callback of this.listeners.get(type) || []) await callback({ type, ...event });
  }

  querySelector(selector) {
    if (!this.children.has(selector)) this.children.set(selector, new MockElement());
    return this.children.get(selector);
  }

  querySelectorAll() { return []; }
  setAttribute() {}
  append() {}
  remove() {}
  close() {}
  showModal() {}
}

function response(status, body = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function createApp(initialStorage = {}, databaseFactory = new IDBFactory(), initialReplies = []) {
  const values = new Map(Object.entries(initialStorage));
  const storage = {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key)
  };
  const document = new MockElement();
  document.createElement = () => new MockElement();
  document.visibilityState = "visible";
  const form = document.querySelector("#sync-form");
  for (const name of ["owner", "repository", "path", "token", "mode"]) {
    form.elements[name] = { value: "" };
  }
  const window = new MockElement();
  window.indexedDB = databaseFactory;
  window.location = { href: "https://example.test/compare.html" };
  const requests = [];
  const replies = [...initialReplies];
  let timerId = 0;
  const context = createContext({
    document,
    window,
    createHighlightStore,
    localStorage: storage,
    history: { replaceState() {} },
    URL,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    CustomEvent: class {
      constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
    },
    console: { error() {} },
    setTimeout: () => ++timerId,
    clearTimeout() {},
    setInterval() {},
    fetch: async (url, options = {}) => {
      requests.push({ url, ...options });
      const next = replies.shift();
      // No real requests are made; an absent remote file is the default.
      if (next instanceof Error) throw next;
      return next ?? response(404);
    }
  });
  await runInContext(`(async () => { ${applicationScript}
    Object.assign(globalThis, { highlightDataChanged, localHighlightData, applyHighlightData, pushHighlights, highlightStore, syncCollaboration, peerStrokes, collaborationScope });
  })()`, context, { filename: "docs/compare.html" });
  // Finish the optional startup pull, without advancing any autosync timers.
  await new Promise(setImmediate);
  return {
    context, storage, document, window, requests, replies,
    unload() {
      const event = {
        type: "beforeunload",
        defaultPrevented: false,
        returnValue: undefined,
        preventDefault() { this.defaultPrevented = true; }
      };
      window.dispatchEvent(event);
      return event;
    },
    listenerCount() { return window.listeners.get("beforeunload")?.size ?? 0; }
  };
}

function expectWarning(app, expected) {
  const event = app.unload();
  assert.equal(event.defaultPrevented, expected);
  assert.equal(Boolean(event.returnValue), expected);
  assert.equal(app.listenerCount(), expected ? 1 : 0);
}

async function addHighlight(app) {
  await app.context.highlightStore.set("polish", 1, [
    { tool: "light", points: [[0.1, 0.2], [0.3, 0.2]] }
  ]);
  app.context.highlightDataChanged();
}

test("a clean page has no unload warning or beforeunload listener", async () => {
  const app = await createApp(configuration);
  expectWarning(app, false);
});

test("local changes warn, persist their pending state, and do not duplicate the listener", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  app.context.highlightDataChanged();
  expectWarning(app, true);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "true");
  // Cancelling a navigation must not clear changes or remove the protection.
  expectWarning(app, true);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "true");
});

test("pending changes restored from storage are protected immediately", async () => {
  const app = await createApp({ ...configuration, [`${prefix}sync:pending`]: "true" });
  expectWarning(app, true);
  assert.equal(app.requests.length, 0, "startup must wait for the retry timer");
});

test("the warning stays during upload and disappears only after successful completion", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  const upload = deferred();
  app.replies.push(response(404), upload.promise);
  const pushing = app.context.pushHighlights();
  await new Promise(setImmediate);
  assert.equal(app.requests.at(-1).method, "PUT");
  expectWarning(app, true);
  upload.resolve(response(200, { content: { sha: "uploaded-sha" } }));
  assert.equal(await pushing, true);
  expectWarning(app, false);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "false");
});

test("an unsuccessful GitHub response leaves changes protected", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  app.replies.push(response(404), response(500));
  assert.equal(await app.context.pushHighlights(), false);
  expectWarning(app, true);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "true");
});

test("a network failure leaves the warning until a successful retry", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  app.replies.push(new Error("offline"));
  assert.equal(await app.context.pushHighlights(), false);
  expectWarning(app, true);
  app.replies.push(response(404), response(200, { content: { sha: "retry-sha" } }));
  assert.equal(await app.context.pushHighlights(), true);
  expectWarning(app, false);
});

test("new changes made during upload remain protected after the older upload succeeds", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  const upload = deferred();
  app.replies.push(response(404), upload.promise);
  const pushing = app.context.pushHighlights();
  await new Promise(setImmediate);
  assert.equal(app.requests.at(-1).method, "PUT");
  app.context.highlightDataChanged();
  upload.resolve(response(200, { content: { sha: "older-version" } }));
  assert.equal(await pushing, true);
  expectWarning(app, true);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "true");
  app.replies.push(response(404), response(200, { content: { sha: "latest-version" } }));
  assert.equal(await app.context.pushHighlights(), true);
  expectWarning(app, false);
});

test("deleting the last highlight is an unsent change even when no strokes remain", async () => {
  const app = await createApp(configuration);
  await app.context.highlightStore.set("polish", 1, []);
  app.context.highlightDataChanged();
  assert.equal(Object.keys(app.context.localHighlightData().highlights.polish).length, 0);
  expectWarning(app, true);
});

test("applying remote highlights clears the warning", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  await app.context.applyHighlightData({ version: 1, highlights: { english: {}, polish: {} } });
  expectWarning(app, false);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "false");
});

test("disabling synchronization removes the warning without deleting local highlights", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  await app.document.querySelector("#sync-disable").emit("click");
  expectWarning(app, false);
  assert.equal(app.context.highlightStore.get("polish", 1).length, 1);
  assert.equal(app.storage.getItem(`${prefix}sync:token`), null);
});

test("read-only mode does not produce a false unsent-changes warning", async () => {
  const app = await createApp({ ...configuration, [`${prefix}sync:mode`]: "read" });
  app.context.highlightDataChanged();
  expectWarning(app, false);
  assert.equal(await app.context.pushHighlights(), false);
});

test("unconfigured local-only mode does not produce a false synchronization warning", async () => {
  const app = await createApp();
  await addHighlight(app);
  expectWarning(app, false);
  assert.equal(await app.context.pushHighlights(), false);
  assert.equal(app.requests.length, 0);
});

test("a failed local save protects unsaved strokes even without synchronization", async () => {
  // Force the fallback store by explicitly disabling IndexedDB.
  const fallback = await createApp({}, null);
  fallback.storage.setItem = () => { throw new Error("Storage full"); };
  await assert.rejects(fallback.context.highlightStore.set("english", 1, [{ tool: "light", points: [[0.1, 0.2]] }]));
  expectWarning(fallback, true);
  assert.equal(fallback.context.localHighlightData().highlights.english[1].length, 1);
  await fallback.document.querySelector("#sync-disable").emit("click");
  expectWarning(fallback, true);
});

test("GitHub upload includes strokes whose local storage write failed", async () => {
  const app = await createApp(configuration, null);
  app.storage.setItem = () => { throw new Error("Storage full"); };
  const strokes = [{ tool: "light", points: [[0.1, 0.2]] }];
  await assert.rejects(app.context.highlightStore.set("polish", 1, strokes));
  app.context.highlightDataChanged();
  app.replies.push(response(404), response(200, { content: { sha: "uploaded-sha" } }));
  assert.equal(await app.context.pushHighlights(), true);
  const upload = JSON.parse(app.requests.find((request) => request.method === "PUT").body);
  assert.deepEqual(JSON.parse(atob(upload.content)).highlights.polish[1], strokes);
});

function uploadedBackupResponse() {
  const data = {
    version: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    highlights: {
      english: { 110: [{ tool: "light", points: [[0.1, 0.2], [0.3, 0.2]] }] },
      polish: { 117: [{ tool: "dark", points: [[0.2, 0.3], [0.4, 0.3]] }] }
    }
  };
  return response(200, { type: "file", sha: "uploaded-backup", encoding: "base64", content: btoa(JSON.stringify(data)) });
}

test("an empty IndexedDB recovers the last uploaded backup even when its SHA is unchanged", async () => {
  const app = await createApp({
    ...configuration,
    [`${prefix}sync:last-uploaded-sha`]: "uploaded-backup",
    [`${prefix}sync:last-uploaded-at`]: "2026-01-01T00:00:00.000Z"
  });
  app.replies.push(uploadedBackupResponse());
  await app.document.querySelector("#sync-button").emit("click");
  assert.equal(app.context.highlightStore.get("english", 110).length, 1);
  assert.equal(app.context.highlightStore.get("polish", 117).length, 1);
  assert.equal(app.context.highlightStore.unsaved, false);
  assert.equal(app.requests.some((request) => request.method === "PUT"), false);
});

test("an unchanged remote SHA still preserves a nonempty local database", async () => {
  const app = await createApp({
    ...configuration,
    [`${prefix}sync:last-uploaded-sha`]: "uploaded-backup"
  });
  await app.context.highlightStore.set("polish", 1, [{ tool: "light", points: [[0.1, 0.2]] }]);
  app.replies.push(uploadedBackupResponse());
  await app.document.querySelector("#sync-button").emit("click");
  assert.equal(app.context.highlightStore.get("polish", 1).length, 1);
  assert.equal(app.context.highlightStore.get("english", 110).length, 0);
  assert.equal(app.requests.some((request) => request.method === "PUT"), false);
});

test("collaboration uploads only the authenticated account file and reads peer/legacy layers", async () => {
  const account = { id: 123, login: "alice" };
  const peer = { id: "456", login: "bob" };
  const strokes = [{ tool: "light", points: [[0.1, 0.2]] }];
  const layer = (author) => response(200, { type: "file", sha: "peer-sha", encoding: "base64", content: btoa(JSON.stringify({version: 1, author, highlights: { english: {}, polish: {1: strokes} }})) });
  const app = await createApp({
    ...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"
  }, new IDBFactory(), [response(200, account), response(404), response(404), response(404)]);
  await addHighlight(app);
  app.replies.push(response(200, account), response(404), response(200, {content: {sha: "alice-sha"}}),
    response(200, [{type: "file", name: "123.json"}, {type: "file", name: "456.json"}]), layer(undefined), layer(peer));
  assert.equal(await app.context.pushHighlights(), true);
  const puts = app.requests.filter(r => r.method === "PUT");
  assert.equal(puts.length, 1);
  assert.match(puts[0].url, /highlights\.json\.users\/123\.json$/);
  const uploaded = JSON.parse(atob(JSON.parse(puts[0].body).content));
  assert.deepEqual(uploaded.author, {id: "123", login: "alice"});
  assert.equal(app.context.peerStrokes("polish", 1).length, 2);
  assert.equal(app.context.peerStrokes("polish", 1)[1].login, "bob");
  assert.equal(app.context.highlightStore.get("polish", 1).length, 1);
  expectWarning(app, false);
  await addHighlight(app);
  app.replies.push(response(200, {id: 456, login: "bob"}));
  assert.equal(await app.context.pushHighlights(), false);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
  expectWarning(app, true);
});

test("collaboration preserves the previous single-user local database", async () => {
  const factory = new IDBFactory();
  const original = await createApp({}, factory);
  await addHighlight(original);
  const app = await createApp({...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"}, factory);
  assert.equal(app.context.highlightStore.get("polish", 1).length, 0);
  const restored = await createApp({}, factory);
  assert.equal(restored.context.highlightStore.get("polish", 1).length, 1);
});

test("collaboration retries a concurrent commit without writing the other person's file", async () => {
  const account = {id: 123, login: "alice"};
  const cfg = {...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"};
  const app = await createApp(cfg, new IDBFactory(), [response(200, account), response(404), response(404), response(404)]);
  await addHighlight(app);
  app.replies.push(response(200, account), response(404), response(409));
  assert.equal(await app.context.pushHighlights(), false);
  expectWarning(app, true);
  app.replies.push(response(200, account), response(404), response(200, {content: {sha: "alice-sha"}}), response(404), response(404));
  assert.equal(await app.context.pushHighlights(), true);
  expectWarning(app, false);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 2);
  assert.ok(app.requests.filter(r => r.method === "PUT").every(r => r.url.endsWith("/123.json")));
});

test("collaboration refuses to overwrite a changed own file", async () => {
  const account = {id: 123, login: "alice"};
  const layer = (sha) => response(200, { type: "file", sha, encoding: "base64", content: btoa(JSON.stringify({version: 1, author: {id: "123", login: "alice"}, highlights: {english: {}, polish: {}}})) });
  const app = await createApp({...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"},
    new IDBFactory(), [response(200, account), layer("old-sha"), response(404), response(404)]);
  await addHighlight(app);
  app.replies.push(response(200, account), layer("new-sha"), response(404), response(404));
  assert.equal(await app.context.pushHighlights(), false);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 0);
  assert.equal(app.context.highlightStore.get("polish", 1).length, 1);
  expectWarning(app, true);
});

test("collaboration permits replacing an expired PAT for the same account with pending edits", async () => {
  const account = {id: 123, login: "alice"};
  const app = await createApp({...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"},
    new IDBFactory(), [response(200, account), response(404), response(404), response(404)]);
  await addHighlight(app);
  const form = app.document.querySelector("#sync-form");
  form.elements.token.value = "replacement-token";
  app.replies.push(response(200, account));
  await form.emit("submit", {preventDefault() {}});
  assert.equal(app.storage.getItem(prefix + "sync:token"), "replacement-token");
  expectWarning(app, true);
});
