// 기록은 메모리에만 두고, 브라우저를 닫으면 사라진다.
const MAX_ENTRIES = 2000;
const MAX_BODY = 100_000;
const FILTER = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };

let recording = false;
let entries = [];
let nextId = 1;
const active = new Map(); // requestId -> entry
const openTabs = new Set(); // 하단 패널이 열린 탭
const ports = new Set();

// 서비스 워커가 30초 유휴로 종료되면 기록이 날아가므로, 필요한 동안만 깨워 둔다.
setInterval(() => {
  if (recording || entries.length || openTabs.size) chrome.runtime.getPlatformInfo();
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
    if (entries.length > MAX_ENTRIES) entries.shift();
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
      broadcast({ type: "clear" });
    }
    if (msg.type === "close") hidePanel(msg.tabId);
  });
  port.postMessage({ type: "init", entries, recording });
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

function hidePanel(tabId) {
  openTabs.delete(tabId);
  chrome.scripting.executeScript({ target: { tabId }, func: removePanel }).catch(() => {});
}

async function toggle(tab) {
  if (openTabs.has(tab.id)) return hidePanel(tab.id);
  try {
    await showPanel(tab.id);
    openTabs.add(tab.id);
  } catch {
    // chrome:// 나 웹스토어처럼 삽입이 금지된 페이지는 별도 창으로 연다.
    chrome.windows.create({ url: "panel.html", type: "popup", width: 1100, height: 500 });
  }
}

chrome.action.onClicked.addListener(toggle);
chrome.tabs.onRemoved.addListener((tabId) => openTabs.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status && openTabs.has(tabId)) showPanel(tabId).catch(() => {});
});
