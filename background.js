// 기록은 메모리에만 두고, 브라우저를 닫으면 사라진다.
const MAX_ENTRIES = 2000;
const MAX_BODY = 100_000;
const FILTER = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };

let recording = false;
let entries = [];
let nextId = 1;
const active = new Map(); // requestId -> entry
const openTabs = new Set(); // 하단 패널이 열린 탭
const windows = new Map(); // tabId -> 그 탭의 독립창 windowId
const ports = new Set();

// 서비스 워커가 30초 유휴로 종료되면 기록이 날아가므로, 필요한 동안만 깨워 둔다.
setInterval(() => {
  if (recording || entries.length || openTabs.size || windows.size) chrome.runtime.getPlatformInfo();
}, 20_000);

function broadcast(msg) {
  for (const p of ports) p.postMessage(msg);
}

function readBody(body) {
  if (!body) return null;
  if (body.formData) return { form: body.formData };
  if (!body.raw) return null;
  const text = body.raw
    .map((part) => (part.bytes ? new TextDecoder().decode(part.bytes.slice(0, MAX_BODY)) : `[파일: ${part.file}]`))
    .join("");
  return { text: text.slice(0, MAX_BODY) };
}

function update(d, changes, done) {
  const entry = active.get(d.requestId);
  if (!entry) return;
  Object.assign(entry, changes);
  if (done) {
    entry.end = d.timeStamp;
    active.delete(d.requestId);
  }
  broadcast({ type: "entry", entry });
}

const listeners = [
  ["onBeforeRequest", ["requestBody"], (d) => {
    const entry = {
      id: nextId++, tabId: d.tabId, start: d.timeStamp, method: d.method,
      url: d.url, type: d.type, body: readBody(d.requestBody),
    };
    active.set(d.requestId, entry);
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) bodies.delete(entries.shift().id);
    broadcast({ type: "entry", entry });
  }],
  ["onSendHeaders", ["requestHeaders", "extraHeaders"], (d) => update(d, { reqHeaders: d.requestHeaders })],
  ["onHeadersReceived", ["responseHeaders", "extraHeaders"], (d) =>
    update(d, { resHeaders: d.responseHeaders, status: d.statusCode, statusLine: d.statusLine })],
  // 리다이렉트는 같은 requestId로 onBeforeRequest가 다시 오므로 여기서 한 줄을 끝낸다.
  ["onBeforeRedirect", ["responseHeaders", "extraHeaders"], (d) =>
    update(d, { resHeaders: d.responseHeaders, status: d.statusCode, statusLine: d.statusLine, redirect: d.redirectUrl }, true)],
  ["onCompleted", ["responseHeaders", "extraHeaders"], (d) =>
    update(d, { resHeaders: d.responseHeaders, status: d.statusCode, statusLine: d.statusLine, cached: d.fromCache }, true)],
  ["onErrorOccurred", [], (d) => update(d, { error: d.error }, true)],
];

function setRecording(on) {
  if (on === recording) return;
  recording = on;
  for (const [name, extra, fn] of listeners) {
    if (!on) chrome.webRequest[name].removeListener(fn);
    else if (extra.length) chrome.webRequest[name].addListener(fn, FILTER, extra);
    else chrome.webRequest[name].addListener(fn, FILTER);
  }
  if (!on) active.clear();
  syncDebugger();
  chrome.action.setBadgeText({ text: on ? "●" : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#c00" });
  broadcast({ type: "recording", recording });
}

chrome.runtime.onConnect.addListener((port) => {
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener((msg) => {
    if (msg.type === "start") setRecording(true);
    if (msg.type === "stop") setRecording(false);
    if (msg.type === "clear") {
      entries = [];
      active.clear();
      bodies.clear();
      broadcast({ type: "clear" });
    }
    if (msg.type === "close") hidePanel(msg.tabId);
    if (msg.type === "detach") {
      hidePanel(msg.tabId, true);
      openWindow(msg.tabId);
    }
    if (msg.type === "capture") {
      msg.on ? captureTabs.add(msg.tabId) : captureTabs.delete(msg.tabId);
      syncDebugger();
    }
    if (msg.type === "getBody") port.postMessage({ type: "body", id: msg.id, body: bodies.get(msg.id) });
  });
  port.postMessage({ type: "init", entries, recording, captureTabs: [...captureTabs] });
  checkUpdate(port);
  reloadIfUpdated();
});

// ---- 업데이트 ----
// 폴더로 설치한 확장은 자동 업데이트가 안 된다. 새 버전이 있는지만 알리고, 파일 교체는 update.bat이 한다.
const MANIFEST_URL = "https://raw.githubusercontent.com/vmaooam/httpcat/main/manifest.json";
const DAY = 24 * 60 * 60 * 1000;
const VERSION = chrome.runtime.getManifest().version;
// 스토어용 패키지에는 update.bat이 없다. 그쪽은 스토어가 업데이트하므로 아래 기능을 쓰지 않는다.
const selfUpdate = fetch(chrome.runtime.getURL("update.bat")).then((r) => r.ok, () => false);

function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

async function checkUpdate(port) {
  if (!(await selfUpdate)) return;
  let { latest = VERSION, checkedAt = 0 } = await chrome.storage.local.get(["latest", "checkedAt"]);
  if (Date.now() - checkedAt > DAY) {
    try {
      latest = (await (await fetch(MANIFEST_URL, { credentials: "omit", cache: "no-store" })).json()).version;
      await chrome.storage.local.set({ latest, checkedAt: Date.now() });
    } catch {
      return; // 오프라인이면 다음에 패널을 열 때 다시 확인한다.
    }
  }
  if (isNewer(latest, VERSION) && ports.has(port)) port.postMessage({ type: "update", version: latest });
}

// 폴더의 파일이 바뀌었으면 스스로 새로고침하고, 열려 있던 패널을 다시 띄운다.
async function reloadIfUpdated() {
  if (!(await selfUpdate)) return;
  const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" }).catch(() => null);
  const disk = await res?.json().catch(() => null);
  if (!disk || disk.version === VERSION) return;
  await chrome.storage.local.set({ reopen: { tabs: [...openTabs], windows: [...windows.keys()] } });
  await Promise.all([...openTabs].map((tabId) =>
    chrome.scripting.executeScript({ target: { tabId }, func: removePanel }).catch(() => {})));
  chrome.runtime.reload();
}

setInterval(() => { if (ports.size) reloadIfUpdated(); }, 5000);

chrome.storage.local.get("reopen").then(async ({ reopen }) => {
  if (!reopen) return;
  await chrome.storage.local.remove("reopen");
  for (const id of reopen.tabs) showPanel(id).then(() => openTabs.add(id), () => {});
  for (const id of reopen.windows) if (await chrome.tabs.get(id).catch(() => null)) openWindow(id);
});

// ---- 응답 본문 ----
// webRequest는 본문을 주지 않아 debugger API로 읽는다. 연결된 동안 크롬이 경고 띠를 띄우므로
// "본문 기록"을 켠 탭에만, 기록 중일 때만 연결한다.
const MAX_CONTENT = 2_000_000; // 본문 하나의 최대 글자 수
const MAX_TOTAL = 50_000_000; // 전체 합계
const bodies = new Map(); // entry.id -> { text, base64, mime, size }
const captureTabs = new Set(); // 본문 기록을 켠 탭
const attached = new Set();
const cdpRequests = new Map(); // CDP 요청 -> { url, method, start, mime }

async function syncDebugger() {
  for (const tabId of new Set([...captureTabs, ...attached])) {
    const want = recording && captureTabs.has(tabId);
    if (want === attached.has(tabId)) continue;
    if (!want) {
      attached.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
      continue;
    }
    attached.add(tabId);
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      await enableNetwork({ tabId });
    } catch (err) {
      // 새 탭 같은 빈 화면에는 연결할 수 없다. 체크는 유지하고 사이트가 열리면 다시 연결한다.
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && !/^https?:/.test(tab.url || "")) attached.delete(tabId);
      else stopCapture(tabId, err.message);
    }
  }
  broadcast({ type: "capture", tabs: [...captureTabs] });
}

function stopCapture(tabId, reason) {
  attached.delete(tabId);
  captureTabs.delete(tabId);
  broadcast({ type: "capture", tabs: [...captureTabs], tabId, reason });
}

async function enableNetwork(target) {
  await chrome.debugger.sendCommand(target, "Network.enable");
  // 다른 사이트의 iframe은 별도 세션이라 따로 연결해야 한다.
  await chrome.debugger.sendCommand(target, "Target.setAutoAttach", {
    autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  });
}

// CDP와 webRequest는 요청 번호가 달라서 탭, 주소, 메서드, 시작 시각으로 짝을 찾는다.
function findEntry(tabId, req) {
  let best = null;
  for (const e of entries) {
    if (e.tabId !== tabId || e.redirect || bodies.has(e.id)) continue;
    if (e.method !== req.method || e.url.split("#")[0] !== req.url) continue;
    if (!best || Math.abs(e.start - req.start) < Math.abs(best.start - req.start)) best = e;
  }
  return best && Math.abs(best.start - req.start) < 2000 ? best : null;
}

function saveBody(entry, body) {
  bodies.set(entry.id, body);
  let total = 0;
  for (const b of bodies.values()) total += b.text.length;
  for (const [id, b] of bodies) {
    if (total <= MAX_TOTAL) break;
    total -= b.text.length;
    bodies.delete(id);
  }
  broadcast({ type: "bodyReady", id: entry.id });
}

chrome.debugger.onEvent.addListener(async (source, method, p) => {
  const { tabId } = source;
  if (!attached.has(tabId)) return;
  if (method === "Target.attachedToTarget") {
    enableNetwork({ tabId, sessionId: p.sessionId }).catch(() => {});
    return;
  }
  const key = `${tabId}/${source.sessionId ?? ""}/${p.requestId}`;
  if (method === "Network.requestWillBeSent") {
    cdpRequests.set(key, { url: p.request.url, method: p.request.method, start: p.wallTime * 1000 });
  } else if (method === "Network.responseReceived") {
    const req = cdpRequests.get(key);
    if (req) req.mime = p.response.mimeType;
  } else if (method === "Network.loadingFailed" || method === "Network.requestServedFromCache") {
    cdpRequests.delete(key); // 메모리 캐시는 webRequest 목록에도 나오지 않는다.
  } else if (method === "Network.loadingFinished") {
    const req = cdpRequests.get(key);
    cdpRequests.delete(key);
    if (!req) return;
    try {
      const r = await chrome.debugger.sendCommand(source, "Network.getResponseBody", { requestId: p.requestId });
      const entry = findEntry(tabId, req);
      if (!entry) return;
      const size = r.body.length;
      const tooBig = size > MAX_CONTENT;
      const text = !tooBig ? r.body : r.base64Encoded ? "" : r.body.slice(0, MAX_CONTENT);
      saveBody(entry, { text, base64: r.base64Encoded, mime: req.mime || "", size, tooBig });
    } catch {
      // 페이지를 떠나면 크롬이 본문을 먼저 버리기도 한다.
    }
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  // 우리가 끊은 경우는 이미 attached에서 빠져 있다.
  if (attached.has(source.tabId)) stopCapture(source.tabId, reason);
});

// ---- 하단 패널 ----

// 페이지 안에서 실행된다. 이미 있으면 아무것도 하지 않는다.
function injectPanel(src, height) {
  const ID = "__httpcat_panel__";
  const root = document.documentElement;
  if (!root || document.getElementById(ID)) return;
  const box = document.createElement("div");
  box.id = ID;
  const bar = document.createElement("div");
  const frame = document.createElement("iframe");
  frame.src = src;
  const css = (el, text) => { el.style.cssText = text.replace(/;/g, " !important;"); };
  css(box, "all:initial;position:fixed;left:0;right:0;bottom:0;z-index:2147483647;display:block;");
  css(bar, "height:5px;background:#b5b5b5;cursor:ns-resize;touch-action:none;display:block;");
  css(frame, "width:100%;height:100%;border:0;display:block;color-scheme:light;background:#fff;");
  box.append(bar, frame);

  const setHeight = (h) => {
    height = Math.max(120, Math.min(h, innerHeight - 40));
    box.style.setProperty("height", height + "px", "important");
    frame.style.setProperty("height", height - 5 + "px", "important");
    root.style.setProperty("padding-bottom", height + "px", "important"); // 맨 아래 내용이 가리지 않게
  };
  setHeight(height);

  bar.onpointerdown = (e) => {
    bar.setPointerCapture(e.pointerId);
    frame.style.setProperty("pointer-events", "none", "important");
    bar.onpointermove = (m) => setHeight(innerHeight - m.clientY);
    bar.onlostpointercapture = () => {
      bar.onpointermove = null;
      frame.style.removeProperty("pointer-events");
      chrome.storage.local.set({ height });
    };
  };
  root.append(box);
}

function removePanel() {
  document.getElementById("__httpcat_panel__")?.remove();
  document.documentElement.style.removeProperty("padding-bottom");
}

async function showPanel(tabId) {
  const { height = 380 } = await chrome.storage.local.get("height");
  await chrome.scripting.executeScript({
    target: { tabId }, injectImmediately: true, func: injectPanel,
    args: [chrome.runtime.getURL(`panel.html?tab=${tabId}`), height],
  });
}

function hidePanel(tabId, keepCapture) {
  openTabs.delete(tabId);
  if (!keepCapture) captureTabs.delete(tabId);
  syncDebugger();
  chrome.scripting.executeScript({ target: { tabId }, func: removePanel }).catch(() => {});
}

async function openWindow(tabId) {
  const win = await chrome.windows.create({ url: `panel.html?tab=${tabId}&win=1`, type: "popup", width: 1100, height: 600 });
  windows.set(tabId, win.id);
}

async function toggle(tab) {
  if (windows.has(tab.id)) return chrome.windows.update(windows.get(tab.id), { focused: true });
  if (openTabs.has(tab.id)) return hidePanel(tab.id);
  try {
    await showPanel(tab.id);
    openTabs.add(tab.id);
  } catch {
    // chrome:// 나 웹스토어처럼 삽입이 금지된 페이지는 독립창으로 연다.
    openWindow(tab.id);
  }
}

chrome.action.onClicked.addListener(toggle);
chrome.windows.onRemoved.addListener((id) => {
  for (const [tabId, winId] of windows) {
    if (winId !== id) continue;
    windows.delete(tabId);
    captureTabs.delete(tabId);
    syncDebugger();
  }
});
chrome.tabs.onRemoved.addListener((tabId) => openTabs.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status && openTabs.has(tabId)) showPanel(tabId).catch(() => {});
  if (info.status === "loading" && captureTabs.has(tabId) && !attached.has(tabId)) syncDebugger();
});
