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
  appended = [];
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
  append(child) { this.appended.push(child); }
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

const initialTime = Date.parse("2026-12-21T09:00:00Z");
async function createApp(initialStorage = {}, databaseFactory = new IDBFactory(), initialReplies = [], clockStart = initialTime) {
  let clock = clockStart;
  class MockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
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
  const settingsToggle = new MockElement();
  document.querySelectorAll = selector => selector === ".sync-settings-toggle" ? [settingsToggle] : [];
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
  const timers = new Map();
  const intervals = new Map();
  const context = createContext({
    document,
    window,
    Date: MockDate,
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
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, {callback, delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(callback, delay) { intervals.set(delay, callback); },
    fetch: async (url, options = {}) => {
      requests.push({ url, ...options });
      const next = replies.shift();
      // No real requests are made; an absent remote file is the default.
      if (next instanceof Error) throw next;
      return next ?? (url === "https://api.github.com/repos/test-owner/test-highlights" ? response(200, { name: "test-highlights" }) : response(404));
    }
  });
  await runInContext(`(async () => { ${applicationScript}
    Object.assign(globalThis, { highlightDataChanged, localHighlightData, applyHighlightData, pushHighlights, highlightStore, syncCollaboration, peerStrokes, collaborationScope });
  })()`, context, { filename: "docs/compare.html" });
  // Finish the optional startup pull, without advancing any autosync timers.
  await new Promise(setImmediate);
  return {
    context, storage, document, window, requests, replies, settingsToggle, timers, intervals,
    advance(milliseconds) { clock += milliseconds; },
    storageSnapshot() { return Object.fromEntries(values); },
    toasts() { return document.querySelector("#toast-container").appended.map(element => ({kind: element.dataset.kind, message: element.textContent})); },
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
  const pushing = app.context.pushHighlights({manual: true});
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
  assert.equal(await app.context.pushHighlights({manual: true}), false);
  expectWarning(app, true);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "true");
});

test("a network failure leaves the warning until a successful retry", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  app.replies.push(new Error("offline"));
  assert.equal(await app.context.pushHighlights({manual: true}), false);
  expectWarning(app, true);
  app.replies.push(response(404), response(200, { content: { sha: "retry-sha" } }));
  assert.equal(await app.context.pushHighlights({manual: true}), true);
  expectWarning(app, false);
});

test("new changes made during upload remain protected after the older upload succeeds", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  const upload = deferred();
  app.replies.push(response(404), upload.promise);
  const pushing = app.context.pushHighlights({manual: true});
  await new Promise(setImmediate);
  assert.equal(app.requests.at(-1).method, "PUT");
  app.context.highlightDataChanged();
  upload.resolve(response(200, { content: { sha: "older-version" } }));
  assert.equal(await pushing, true);
  expectWarning(app, true);
  assert.equal(app.storage.getItem(`${prefix}sync:pending`), "true");
  app.replies.push(response(404), response(200, { content: { sha: "latest-version" } }));
  assert.equal(await app.context.pushHighlights({manual: true}), true);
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
  assert.equal(await app.context.pushHighlights({manual: true}), false);
});

test("unconfigured local-only mode does not produce a false synchronization warning", async () => {
  const app = await createApp();
  await addHighlight(app);
  expectWarning(app, false);
  assert.equal(await app.context.pushHighlights({manual: true}), false);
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
  assert.equal(await app.context.pushHighlights({manual: true}), true);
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
  assert.equal(await app.context.pushHighlights({manual: true}), true);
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
  assert.equal(await app.context.pushHighlights({manual: true}), false);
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
  assert.equal(await app.context.pushHighlights({manual: true}), false);
  expectWarning(app, true);
  app.replies.push(response(200, account), response(404), response(200, {content: {sha: "alice-sha"}}), response(404), response(404));
  assert.equal(await app.context.pushHighlights({manual: true}), true);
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
  assert.equal(await app.context.pushHighlights({manual: true}), false);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 0);
  assert.equal(app.context.highlightStore.get("polish", 1).length, 1);
  expectWarning(app, true);
});

test("collaboration permits replacing an expired PAT for the same account with pending edits", async () => {
  const account = {id: 123, login: "alice"};
  const app = await createApp({...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"},
    new IDBFactory(), [response(200, account), response(404), response(404), response(404)]);
  await addHighlight(app);
  app.advance(10_000);
  const form = app.document.querySelector("#sync-form");
  form.elements.token.value = "replacement-token";
  app.replies.push(response(200, account));
  await form.emit("submit", {preventDefault() {}});
  assert.equal(app.storage.getItem(prefix + "sync:token"), "replacement-token");
  expectWarning(app, true);
  assert.equal(app.requests.some(r => r.method === "PUT"), false);
  assert.equal([...app.timers.values()].find(t => t.callback === app.context.pushHighlights).delay, 80_000);
});

const aliceAccount = {id: 123, login: "alice"};
const collaborationConfiguration = {...configuration, [prefix + "sync:mode"]: "collaborate", [prefix + "sync:account-id"]: "123", [prefix + "sync:login"]: "alice"};
const emptyCollaborationReplies = () => [response(200, aliceAccount), response(404), response(404), response(404), response(200, {name: "test-highlights"})];

function ownCollaborationLayer(sha = "alice-sha", highlights = {english: {}, polish: {}}) {
  return response(200, {type: "file", sha, encoding: "base64", content: btoa(JSON.stringify({version: 1, author: {id: "123", login: "alice"}, highlights}))});
}

test("collaboration upload visibly starts and confirms GitHub persistence even during background polling", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  app.advance(90_000);
  const upload = deferred();
  const initialToastCount = app.toasts().length;
  app.replies.push(response(200, aliceAccount), response(404), upload.promise, response(404), response(404));
  const pending = app.context.syncCollaboration({upload: true, quiet: true});
  await new Promise(setImmediate);
  assert.equal(app.requests.at(-1).method, "PUT");
  assert.deepEqual(app.toasts().slice(initialToastCount).map(t => t.kind), ["info"]);
  assert.match(app.toasts().at(-1).message, /Rozpoczęto wysyłanie/);
  expectWarning(app, true);
  upload.resolve(response(200, {content: {sha: "alice-sha"}}));
  assert.equal(await pending, true);
  assert.deepEqual(app.toasts().slice(initialToastCount).map(t => t.kind), ["info", "success"]);
  assert.match(app.toasts().at(-1).message, /zostały zapisane na GitHubie/);
  expectWarning(app, false);
  assert.equal(app.document.querySelector("#sync-button").dataset.state, "synced");
});

test("explicit collaboration refresh shows start and success, unchanged periodic refreshes are silent", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  assert.equal(app.toasts().at(-1).kind, "success", "initial connection is visible");
  const count = app.toasts().length;
  app.replies.push(...emptyCollaborationReplies());
  assert.equal(await app.context.syncCollaboration({quiet: true}), true);
  assert.equal(app.toasts().length, count);
  app.replies.push(...emptyCollaborationReplies());
  await app.document.querySelector("#sync-button").emit("click");
  assert.deepEqual(app.toasts().slice(count).map(t => t.kind), ["info", "success"]);
  assert.match(app.toasts().at(-1).message, /Zakreślenia współpracy są aktualne/);
});

test("quiet collaboration refresh notifies about changed peer layers only once per revision", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  const peer = (sha) => response(200, {type: "file", sha, encoding: "base64", content: btoa(JSON.stringify({version: 1, author: {id: "456", login: "bob"}, highlights: {english: {}, polish: {1: [{tool: "light", points: [[0.1, 0.2]]}]}}}))});
  const refresh = (sha) => [response(200, aliceAccount), response(404), response(200, [{type: "file", name: "456.json"}]), response(404), peer(sha)];
  const count = app.toasts().length;
  app.replies.push(...refresh("peer-1"));
  assert.equal(await app.context.syncCollaboration({quiet: true}), true);
  assert.equal(app.context.peerStrokes("polish", 1).length, 1);
  assert.equal(app.toasts().length, count + 1);
  app.replies.push(...refresh("peer-1"));
  assert.equal(await app.context.syncCollaboration({quiet: true}), true);
  assert.equal(app.toasts().length, count + 1);
  app.replies.push(...refresh("peer-2"));
  assert.equal(await app.context.syncCollaboration({quiet: true}), true);
  assert.equal(app.toasts().length, count + 2);
});

test("an unchanged empty own layer does not generate repeated success toasts", async () => {
  const refresh = () => [response(200, aliceAccount), ownCollaborationLayer(), response(404), response(404)];
  const app = await createApp(collaborationConfiguration, new IDBFactory(), refresh());
  const count = app.toasts().length;
  app.replies.push(...refresh());
  assert.equal(await app.context.syncCollaboration({quiet: true}), true);
  assert.equal(app.toasts().length, count);
});

test("a background upload failure is visible, survives opening settings, and does not spam repeated alerts", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  app.advance(90_000);
  app.replies.push(response(200, aliceAccount), response(404), response(403));
  assert.equal(await app.context.syncCollaboration({upload: true, quiet: true}), false);
  assert.equal(app.toasts().at(-1).kind, "error");
  assert.match(app.toasts().at(-1).message, /HTTP 403.*Contents: Read and write/);
  const button = app.document.querySelector("#sync-button");
  const status = app.document.querySelector("#sync-status");
  assert.equal(button.dataset.state, "error");
  const message = status.textContent;
  await app.settingsToggle.emit("click");
  assert.equal(button.dataset.state, "error");
  assert.equal(status.textContent, message);
  assert.equal(button.title, message);
  const count = app.toasts().length;
  app.replies.push(response(200, aliceAccount), response(404), response(403));
  assert.equal(await app.context.syncCollaboration({upload: true, quiet: true}), false);
  assert.equal(app.toasts().length, count);
  expectWarning(app, true);
  app.replies.push(response(200, aliceAccount), response(404), response(200, {content: {sha: "alice-sha"}}), response(404), response(404));
  assert.equal(await app.context.syncCollaboration({upload: true, quiet: true}), true);
  assert.equal(app.toasts().at(-1).kind, "success");
  assert.equal(button.dataset.state, "synced");
  expectWarning(app, false);
});

test("collaboration does not report success when all paths and the repository itself are inaccessible", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), [response(200, aliceAccount), response(404), response(404), response(404), response(404)]);
  const status = app.document.querySelector("#sync-status");
  assert.equal(app.document.querySelector("#sync-button").dataset.state, "error");
  assert.match(status.textContent, /repozytorium.*HTTP 404/);
  assert.equal(app.toasts().at(-1).kind, "error");
  assert.equal(app.requests.at(-1).url, "https://api.github.com/repos/test-owner/test-highlights");
  assert.equal(app.toasts().some(t => t.kind === "success"), false);
});

test("successful upload is reported separately from failed peer download", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  const count = app.toasts().length;
  app.replies.push(response(200, aliceAccount), response(404), response(200, {content: {sha: "alice-sha"}}), response(500));
  assert.equal(await app.context.pushHighlights({manual: true}), false);
  assert.deepEqual(app.toasts().slice(count).map(t => t.kind), ["info", "success", "error"]);
  assert.match(app.toasts().at(-1).message, /listy współpracowników.*HTTP 500/);
  expectWarning(app, false);
});

test("edits during a collaboration upload stay pending and get a warning rather than a false complete confirmation", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  const upload = deferred();
  const count = app.toasts().length;
  app.replies.push(response(200, aliceAccount), response(404), upload.promise, response(404), response(404));
  const pushing = app.context.pushHighlights({manual: true});
  await new Promise(setImmediate);
  await addHighlight(app);
  upload.resolve(response(200, {content: {sha: "earlier-sha"}}));
  assert.equal(await pushing, true);
  assert.deepEqual(app.toasts().slice(count).map(t => t.kind), ["info", "warning"]);
  assert.match(app.toasts().at(-1).message, /Nowsze zakreślenia/);
  expectWarning(app, true);
  assert.equal(app.document.querySelector("#sync-button").dataset.state, "pending");
  app.replies.push(response(200, aliceAccount), ownCollaborationLayer("earlier-sha"), response(200, {content: {sha: "latest-sha"}}), response(404), response(404));
  assert.equal(await app.context.pushHighlights({manual: true}), true);
  expectWarning(app, false);
});

test("the actual ninety-second collaboration autosave timer uploads pending changes and announces completion", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  const autosave = [...app.timers.values()].find(t => t.delay === 90_000 && t.callback === app.context.pushHighlights);
  assert.ok(autosave, "collaboration must schedule pushHighlights after ninety seconds");
  app.advance(89_999);
  assert.equal(await autosave.callback(), false);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 0);
  app.advance(1);
  app.replies.push(response(200, aliceAccount), response(404), response(200, {content: {sha: "alice-sha"}}), response(404), response(404));
  const count = app.toasts().length;
  assert.equal(await autosave.callback(), true);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
  assert.deepEqual(app.toasts().slice(count).map(t => t.kind), ["info", "success"]);
  expectWarning(app, false);
  app.replies.push(response(200, aliceAccount), ownCollaborationLayer("alice-sha"), response(404), response(404));
  const afterUpload = app.toasts().length;
  assert.ok(app.intervals.has(20_000));
  app.intervals.get(20_000)();
  await new Promise(setImmediate);
  assert.equal(app.toasts().length, afterUpload, "unchanged periodic refreshes should be silent");
});

function scheduledUpload(app) {
  return [...app.timers.values()].find(t => t.callback === app.context.pushHighlights);
}

function queueUpload(app, mode) {
  if (mode === "collaborate") app.replies.push(response(200, aliceAccount), response(404), response(200, {content: {sha: "alice-sha"}}), response(404), response(404));
  else app.replies.push(response(404), response(200, {content: {sha: "single-sha"}}));
}

for (const mode of ["write", "collaborate"]) {
  const config = mode === "collaborate" ? collaborationConfiguration : configuration;
  const startup = () => mode === "collaborate" ? emptyCollaborationReplies() : [response(404)];

  test(`${mode}: every edit restarts the full ninety-second delay`, async () => {
    const app = await createApp(config, new IDBFactory(), startup());
    await addHighlight(app);
    assert.equal(scheduledUpload(app).delay, 90_000);
    const oldTimer = scheduledUpload(app);
    app.advance(60_000);
    await addHighlight(app);
    assert.equal(scheduledUpload(app).delay, 90_000);
    assert.equal(app.storage.getItem(prefix + "sync:last-change-at"), String(initialTime + 60_000));
    app.advance(30_000);
    assert.equal(await oldTimer.callback(), false, "an obsolete timer must not upload");
    assert.equal(scheduledUpload(app).delay, 60_000);
    assert.equal(app.requests.some(r => r.method === "PUT"), false);
    app.advance(59_999);
    assert.equal(await scheduledUpload(app).callback(), false);
    app.advance(1);
    queueUpload(app, mode);
    assert.equal(await scheduledUpload(app).callback(), true);
    assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
    assert.equal(scheduledUpload(app), undefined);
    expectWarning(app, false);
  });

  test(`${mode}: explicit sync button uploads immediately and cancels the automatic write`, async () => {
    const app = await createApp(config, new IDBFactory(), startup());
    await addHighlight(app);
    const oldTimer = scheduledUpload(app);
    app.advance(1_000);
    queueUpload(app, mode);
    await app.document.querySelector("#sync-button").emit("click");
    assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
    assert.equal(scheduledUpload(app), undefined);
    app.advance(90_000);
    assert.equal(await oldTimer.callback(), false);
    assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
    expectWarning(app, false);
  });

  test(`${mode}: reload keeps the remaining inactivity time and pending local data`, async () => {
    const factory = new IDBFactory();
    const app = await createApp(config, factory, startup());
    await addHighlight(app);
    const reopened = await createApp(app.storageSnapshot(), factory, [], initialTime + 30_000);
    assert.equal(reopened.requests.length, 0, "restart may not issue an early write");
    assert.equal(scheduledUpload(reopened).delay, 60_000);
    assert.equal(reopened.context.highlightStore.get("polish", 1).length, 1);
    reopened.advance(59_999);
    assert.equal(await scheduledUpload(reopened).callback(), false);
    reopened.advance(1);
    queueUpload(reopened, mode);
    assert.equal(await scheduledUpload(reopened).callback(), true);
    assert.equal(reopened.requests.filter(r => r.method === "PUT").length, 1);
    expectWarning(reopened, false);
  });

  test(`${mode}: new edits during automatic preflight postpone the actual PUT`, async () => {
    const app = await createApp(config, new IDBFactory(), startup());
    await addHighlight(app);
    app.advance(90_000);
    const lookup = deferred();
    if (mode === "collaborate") app.replies.push(response(200, aliceAccount), lookup.promise, response(404), response(404), response(200));
    else app.replies.push(lookup.promise);
    const attempted = scheduledUpload(app).callback();
    await new Promise(setImmediate);
    app.advance(1_000);
    await addHighlight(app);
    lookup.resolve(response(404));
    await attempted;
    assert.equal(app.requests.some(r => r.method === "PUT"), false);
    assert.equal(scheduledUpload(app).delay, 90_000);
    expectWarning(app, true);
    app.advance(90_000);
    queueUpload(app, mode);
    assert.equal(await scheduledUpload(app).callback(), true);
    assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
    expectWarning(app, false);
  });
}

test("collaboration polling, focus and reconnection download peers without bypassing the upload delay", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  const localStroke = app.context.highlightStore.get("polish", 1)[0];
  const peer = response(200, {type: "file", sha: "peer-1", encoding: "base64", content: btoa(JSON.stringify({version: 1, author: {id: "456", login: "bob"}, highlights: {english: {}, polish: {1: [{tool: "dark", points: [[0.4, 0.5]]}]}}}))});
  const refresh = () => [response(200, aliceAccount), response(404), response(200, [{type: "file", name: "456.json"}]), response(404), peer];

  app.advance(5_000);
  app.replies.push(...refresh());
  await app.window.emit("focus");
  await new Promise(setImmediate);
  assert.equal(app.context.peerStrokes("polish", 1).length, 1);
  assert.deepEqual(app.context.highlightStore.get("polish", 1)[0], localStroke);
  assert.equal(app.requests.some(r => r.method === "PUT"), false);

  app.advance(15_000);
  app.replies.push(...refresh());
  app.intervals.get(20_000)();
  await new Promise(setImmediate);
  assert.equal(app.requests.some(r => r.method === "PUT"), false);

  app.advance(25_000);
  app.replies.push(...refresh());
  await app.window.emit("online");
  await new Promise(setImmediate);
  assert.equal(app.requests.some(r => r.method === "PUT"), false);
  assert.equal(scheduledUpload(app).delay, 45_000);
  expectWarning(app, true);

  app.advance(45_000);
  queueUpload(app, "collaborate");
  assert.equal(await scheduledUpload(app).callback(), true);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
  expectWarning(app, false);
});

test("legacy pending changes without a recorded timestamp wait ninety seconds after upgrade", async () => {
  const app = await createApp({...collaborationConfiguration, [prefix + "sync:pending"]: "true"});
  assert.equal(app.storage.getItem(prefix + "sync:last-change-at"), String(initialTime));
  assert.equal(scheduledUpload(app).delay, 90_000);
  assert.equal(app.requests.length, 0);
});

test("single-player reconnect before the deadline does not send pending changes", async () => {
  const app = await createApp(configuration);
  await addHighlight(app);
  app.advance(30_000);
  await app.window.emit("online");
  await new Promise(setImmediate);
  assert.equal(app.requests.some(r => r.method === "PUT"), false);
  assert.equal(scheduledUpload(app).delay, 60_000);
  app.advance(60_000);
  queueUpload(app, "write");
  assert.equal(await scheduledUpload(app).callback(), true);
});

test("a successful read-only collaboration poll must not clear a still-pending upload failure", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  app.advance(90_000);
  app.replies.push(response(200, aliceAccount), response(404), response(403));
  assert.equal(await scheduledUpload(app).callback(), false);
  const status = app.document.querySelector("#sync-status");
  const failedMessage = status.textContent;
  assert.match(failedMessage, /HTTP 403/);
  const count = app.toasts().length;
  app.replies.push(...emptyCollaborationReplies());
  app.intervals.get(20_000)();
  await new Promise(setImmediate);
  assert.equal(status.textContent, failedMessage);
  assert.equal(app.document.querySelector("#sync-button").dataset.state, "error");
  assert.equal(app.toasts().length, count);
  app.advance(20_000);
  queueUpload(app, "collaborate");
  assert.equal(await scheduledUpload(app).callback(), true);
  assert.equal(app.document.querySelector("#sync-button").dataset.state, "synced");
  expectWarning(app, false);
});

test("initially connecting a single-player backup with existing local highlights waits for the deadline", async () => {
  const app = await createApp();
  await addHighlight(app);
  const form = app.document.querySelector("#sync-form");
  for (const [key, value] of Object.entries(configuration)) {
    const field = key.split(":").at(-1);
    form.elements[field].value = value;
  }
  app.replies.push(response(404));
  await form.emit("submit", {preventDefault() {}});
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 0);
  assert.equal(scheduledUpload(app).delay, 90_000);
  assert.equal(app.document.querySelector("#sync-button").dataset.state, "pending");
  app.advance(90_000);
  queueUpload(app, "write");
  assert.equal(await scheduledUpload(app).callback(), true);
  expectWarning(app, false);
});

test("a read-only poll in progress does not lose the due collaboration autosave", async () => {
  const app = await createApp(collaborationConfiguration, new IDBFactory(), emptyCollaborationReplies());
  await addHighlight(app);
  app.advance(89_000);
  const read = deferred();
  app.replies.push(response(200, aliceAccount), read.promise, response(404), response(404), response(200));
  const refresh = app.context.syncCollaboration({quiet: true});
  await new Promise(setImmediate);
  app.advance(1_000);
  assert.equal(await scheduledUpload(app).callback(), false);
  assert.equal(scheduledUpload(app).delay, 1_000);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 0);
  read.resolve(response(404));
  assert.equal(await refresh, true);
  app.advance(1_000);
  queueUpload(app, "collaborate");
  assert.equal(await scheduledUpload(app).callback(), true);
  assert.equal(app.requests.filter(r => r.method === "PUT").length, 1);
  expectWarning(app, false);
});
