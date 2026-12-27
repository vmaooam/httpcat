const $ = (id) => document.getElementById(id);
let tabId = Number(new URLSearchParams(location.search).get("tab")) || null; // 독립창에서는 보고 있는 탭을 따라 바뀐다
const inWindow = new URLSearchParams(location.search).has("win");
const MAX_ENTRIES = 2000;

const entries = new Map(); // id -> entry
const rows = new Map(); // id -> tr
let selected = null;
let view = "headers";
let blockRules = [];
let port;
let captureTabs = [];
let body = null; // 마지막으로 받은 { id, body }

// ---- 표시용 도우미 ----
function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
const header = (list, name) => list?.find((h) => h.name.toLowerCase() === name)?.value;
const headerText = (h) => h.value ?? new TextDecoder().decode(new Uint8Array(h.binaryValue));
const decode = (s) => { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s; } };
const pad = (n, len = 2) => String(n).padStart(len, "0");
function clock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function pairs(text) {
  return text.split("&").filter(Boolean).map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? [decode(p), ""] : [decode(p.slice(0, i)), decode(p.slice(i + 1))];
  });
}
// 확장 API는 전송 바이트를 주지 않으므로 헤더 길이로 어림한다.
const sentSize = (e) => e.reqHeaders?.reduce((n, h) => n + h.name.length + headerText(h).length + 4, 0);

function cells(e) {
  const type = (header(e.resHeaders, "content-type") || e.type).split(";")[0];
  return [
    clock(e.start),
    e.end ? ((e.end - e.start) / 1000).toFixed(3) : "*",
    sentSize(e) ?? "*",
    e.cached ? "(cache)" : header(e.resHeaders, "content-length") ?? "*",
    e.method,
    e.error ? (e.error.includes("BLOCKED_BY_CLIENT") ? "차단됨" : "Error") : e.status ?? "*",
    e.redirect ? "Redirect" : type,
    e.url,
  ];
}

// ---- 목록 ----
function matches(e) {
  if ($("onlyTab").checked && e.tabId !== tabId) return false;
  const q = $("filter").value.trim().toLowerCase();
  return !q || cells(e).slice(4).join(" ").toLowerCase().includes(q);
}

function paint(tr, e) {
  tr.className = e.error ? "error" : e.redirect ? "redirect" : e.end ? "" : "pending";
  tr.classList.toggle("selected", e.id === selected);
  const values = cells(e);
  if (!tr.children.length) {
    for (const _ of values) tr.append(el("td"));
    const btn = el("button", "차단");
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const on = blockedBy(e);
      on.length ? unblock(on) : blockHost(e);
    };
    const td = el("td");
    td.append(btn);
    tr.append(td);
    tr.onclick = () => select(e.id);
  }
  values.forEach((v, i) => { tr.children[i].textContent = v; });
  const on = blockedBy(e);
  const btn = tr.lastElementChild.firstElementChild;
  btn.classList.toggle("on", on.length > 0);
  btn.textContent = on.length ? "차단됨" : "차단";
  btn.title = on.length ? `누르면 해제: ${on.map(ruleTarget).join(", ")}` : `${new URL(e.url).hostname} 전체 차단`;
  tr.children[5].title = e.error || e.statusLine || "";
  tr.children[7].title = e.url;
}

function put(e) {
  entries.set(e.id, e);
  let tr = rows.get(e.id);
  if (matches(e)) {
    if (!tr) {
      tr = el("tr");
      rows.set(e.id, tr);
      // 필터 조건이 응답 후에야 맞을 수 있으므로 시작 순서를 지켜 끼워 넣는다.
      let after = $("rows").lastElementChild;
      while (after && Number(after.dataset.id) > e.id) after = after.previousElementSibling;
      tr.dataset.id = e.id;
      after ? after.after(tr) : $("rows").prepend(tr);
    }
    paint(tr, e);
  } else if (tr) {
    tr.remove();
    rows.delete(e.id);
  }
  if (entries.size > MAX_ENTRIES) {
    const old = entries.keys().next().value;
    entries.delete(old);
    rows.get(old)?.remove();
    rows.delete(old);
  }
}

let scheduled = false;
function afterChange() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    $("count").textContent = `${rows.size} / ${entries.size}`;
    if ($("autoscroll").checked) $("list").scrollTop = $("list").scrollHeight;
  }, 50);
}

function rebuild() {
  $("rows").replaceChildren();
  rows.clear();
  for (const e of [...entries.values()]) put(e);
  afterChange();
}

function select(id) {
  rows.get(selected)?.classList.remove("selected");
  selected = id;
  rows.get(id)?.classList.add("selected");
  if (view === "blocked") view = "headers";
  renderDetail();
}

// ---- 상세 ----
function table(heads, data, empty) {
  const box = el("div");
  const t = el("table");
  const tr = el("tr");
  heads.forEach((h) => tr.append(el("th", h)));
  const thead = el("thead");
  thead.append(tr);
  t.append(thead);
  for (const row of data) {
    const r = el("tr");
    row.forEach((c) => {
      const td = el("td");
      td.append(c);
      r.append(td);
    });
    t.append(r);
  }
  box.append(t);
  if (!data.length) box.append(el("p", empty));
  return box;
}

const views = {
  headers(e) {
    const u = new URL(e.url);
    const list = (hs) => (hs || []).map((h) => [h.name, headerText(h)]);
    const req = [["(Request-Line)", `${e.method} ${u.pathname}${u.search}`], ...list(e.reqHeaders)];
    const res = list(e.resHeaders);
    if (e.statusLine) res.unshift(["(Status-Line)", e.statusLine]);
    if (e.error) res.unshift(["(Error)", e.error]);
    return [table(["Request Header", "Value"], req), table(["Response Header", "Value"], res, "응답 없음")];
  },
  cookies(e) {
    const split = (s) => {
      const i = s.indexOf("=");
      return i < 0 ? ["", s.trim()] : [s.slice(0, i).trim(), s.slice(i + 1).trim()];
    };
    const sent = (header(e.reqHeaders, "cookie") || "").split(";").filter((s) => s.trim()).map(split);
    const got = (e.resHeaders || []).filter((h) => h.name.toLowerCase() === "set-cookie")
      .flatMap((h) => headerText(h).split("\n")).map(split);
    return [
      table(["Cookies Sent", "Value"], sent, "보낸 쿠키 없음"),
      table(["Cookies Received", "Value"], got, "받은 쿠키 없음"),
    ];
  },
  query(e) {
    return [table(["Parameter", "Value"], pairs(new URL(e.url).search.slice(1)), "쿼리 문자열 없음")];
  },
  post(e) {
    if (!e.body) return [el("p", "POST 데이터 없음")];
    if (e.body.form) {
      const data = Object.entries(e.body.form).flatMap(([k, vs]) => vs.map((v) => [k, String(v)]));
      return [table(["Parameter", "Value"], data, "")];
    }
    const box = el("div");
    box.append(el("pre", e.body.text));
    return [box];
  },
  content(e) {
    if (body?.id !== e.id) {
      port.postMessage({ type: "getBody", id: e.id });
      return [];
    }
    const b = body.body;
    if (e.redirect) return [el("p", "리다이렉트 응답은 본문을 읽을 수 없습니다.")];
    if (!b) return [el("p", "기록된 본문이 없습니다. 하단 패널에서 \"본문 기록\"을 켜고 페이지를 새로고침하세요.")];
    const box = el("div");
    if (b.tooBig) box.append(el("p", "본문이 너무 커서 " + (b.base64 ? "표시하지 않습니다." : "앞부분만 표시합니다.")));
    if (!b.base64) box.append(b.text ? el("pre", $("pretty").checked ? prettyJson(b.text) : b.text) : el("p", "빈 응답"));
    else if (b.text && b.mime.startsWith("image/")) {
      const img = el("img");
      img.src = `data:${b.mime};base64,${b.text}`;
      box.append(img);
    } else if (b.text) box.append(el("p", `텍스트가 아닌 데이터 (${b.mime}, 약 ${Math.round((b.size * 3) / 4096)} KB)`));
    return [box];
  },
};

// JSON.parse로 다시 만들면 큰 숫자(상품 번호 등)가 바뀔 수 있어, 원문을 그대로 두고 줄바꿈만 넣는다.
function prettyJson(text) {
  if (!/^\s*[{[]/.test(text)) return text;
  try { JSON.parse(text); } catch { return text; }
  let out = "";
  let depth = 0;
  let prev = "";
  const newline = () => "\n" + "  ".repeat(depth);
  for (const t of text.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    const closing = t === "}" || t === "]";
    const opened = prev === "{" || prev === "[";
    if (closing) depth--;
    if (closing !== opened && (closing || opened)) out += newline();
    out += t;
    if (t === "{" || t === "[") depth++;
    if (t === ",") out += newline();
    if (t === ":") out += " ";
    prev = t;
  }
  return out;
}

// ---- 본문 검색 ----
const MAX_FOUND = 5000;
let found = [];
let current = 0;

function find() {
  found = [];
  current = 0;
  const q = $("find").value;
  const node = view === "content" ? $("view").querySelector("pre")?.firstChild : null;
  if (q && node) {
    for (const m of node.data.matchAll(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"))) {
      const r = new Range();
      r.setStart(node, m.index);
      r.setEnd(node, m.index + m[0].length);
      if (found.push(r) === MAX_FOUND) break;
    }
  }
  CSS.highlights.set("found", new Highlight(...found));
  showFound(0);
}

function showFound(step) {
  const n = found.length;
  current = n ? (current + step + n) % n : 0;
  CSS.highlights.set("current", new Highlight(...found.slice(current, current + 1)));
  CSS.highlights.get("current").priority = 1;
  $("findCount").textContent = !$("find").value ? "" : n ? `${current + 1} / ${n}${n === MAX_FOUND ? "+" : ""}` : "없음";
  if (!n) return;
  const box = $("view").firstElementChild;
  box.scrollTop += found[current].getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2;
}

async function renderDetail() {
  document.querySelectorAll("#tabs > button").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  const e = entries.get(selected);
  $("actions").style.display = e && view !== "blocked" ? "" : "none";
  if (e) $("blockHost").textContent = `${new URL(e.url).hostname} 차단`;
  $("contentBar").style.display = view === "content" ? "" : "none";
  if (view === "blocked") return renderBlocked();
  $("view").replaceChildren(...(e ? views[view](e) : [el("p", "위 목록에서 요청을 선택하세요.")]));
  find();
}

// ---- 차단 (declarativeNetRequest 동적 규칙이라 브라우저를 껐다 켜도 유지된다) ----
const dnr = chrome.declarativeNetRequest;
const ruleTarget = ({ condition: c }) => c.requestDomains?.[0] ?? c.urlFilter.slice(1);
const unblock = (list) => dnr.updateDynamicRules({ removeRuleIds: list.map((r) => r.id) }).then(refreshBlocked);

function blockedBy(e) {
  const host = "." + new URL(e.url).hostname;
  return blockRules.filter((r) => (r.condition.requestDomains ? host.endsWith("." + ruleTarget(r)) : e.url.startsWith(ruleTarget(r))));
}

async function addRule(condition) {
  const rules = await dnr.getDynamicRules();
  const key = (c) => c.requestDomains?.[0] ?? c.urlFilter;
  if (rules.some((r) => key(r.condition) === key(condition))) return;
  const id = Math.max(0, ...rules.map((r) => r.id)) + 1;
  await dnr.updateDynamicRules({ addRules: [{ id, action: { type: "block" }, condition }] });
}
const blockHost = (e) => addRule({ requestDomains: [new URL(e.url).hostname] }).then(refreshBlocked);
function blockUrl(e) {
  const u = new URL(e.url);
  return addRule({ urlFilter: `|${u.origin}${u.pathname}` }).then(refreshBlocked);
}

async function refreshBlocked() {
  blockRules = await dnr.getDynamicRules();
  $("blockedCount").textContent = blockRules.length;
  for (const [id, tr] of rows) paint(tr, entries.get(id));
  if (view === "blocked") renderBlocked();
}

async function renderBlocked() {
  const rules = await dnr.getDynamicRules();
  if (view !== "blocked") return;
  const data = rules.map((r) => {
    const btn = el("button", "해제");
    btn.style.borderColor = "#bbb";
    btn.onclick = () => unblock([r]);
    const c = r.condition;
    return [c.requestDomains ? `${c.requestDomains[0]} (하위 도메인 포함)` : c.urlFilter.slice(1), btn];
  });
  const t = table(["차단 대상", ""], data, "차단한 항목 없음");
  t.querySelector("th").style.width = "80%";
  $("view").replaceChildren(t);
}

// ---- 연결 및 버튼 ----
function connect() {
  port = chrome.runtime.connect();
  port.onMessage.addListener((msg) => {
    if (msg.type === "init") {
      entries.clear();
      msg.entries.forEach((e) => entries.set(e.id, e));
      rebuild();
      showRecording(msg.recording);
      captureTabs = msg.captureTabs;
      $("capture").checked = captureTabs.includes(tabId);
    }
    if (msg.type === "recording") showRecording(msg.recording);
    if (msg.type === "capture") {
      captureTabs = msg.tabs;
      $("capture").checked = captureTabs.includes(tabId);
      if (msg.reason && msg.tabId === tabId) $("captureLabel").title = `본문 기록이 꺼졌습니다: ${msg.reason}`;
    }
    if (msg.type === "update") {
      $("update").style.display = "";
      $("update").textContent = `새 버전 ${msg.version}`;
      $("update").title = "HttpCat 폴더의 update.bat을 더블클릭하세요. 누르면 안내를 엽니다.";
    }
    if (msg.type === "body" && msg.id === selected) {
      body = msg;
      if (view === "content") renderDetail();
    }
    if (msg.type === "bodyReady" && msg.id === selected) {
      body = null;
      if (view === "content") renderDetail();
    }
    if (msg.type === "clear") {
      entries.clear();
      body = null;
      selected = null;
      rebuild();
      renderDetail();
    }
    if (msg.type === "entry") {
      put(msg.entry);
      afterChange();
      if (msg.entry.id === selected && view !== "blocked" && view !== "content") renderDetail();
    }
  });
  port.onDisconnect.addListener(() => setTimeout(connect, 300));
}
function showRecording(on) {
  $("start").disabled = on;
  $("stop").disabled = !on;
}
const send = (type) => port.postMessage({ type, tabId });

$("version").textContent = `v${chrome.runtime.getManifest().version}`;
$("start").onclick = () => send("start");
$("stop").onclick = () => send("stop");
$("clear").onclick = () => send("clear");
$("close").onclick = () => (inWindow ? window.close() : send("close"));
$("detach").style.display = inWindow ? "none" : "";
$("detach").onclick = () => send("detach");
if (inWindow) {
  const setTitle = (tab) => { document.title = `HttpCat - ${tab.title || "새 탭"}`; };
  // 마지막으로 쓴 브라우저 창에서 보고 있는 탭을 따라간다. 이 독립창 자신은 제외된다.
  const follow = async () => {
    const w = await chrome.windows.getLastFocused({ populate: true, windowTypes: ["normal"] }).catch(() => null);
    const tab = w?.tabs.find((t) => t.active);
    if (!tab || tab.id === tabId) return;
    // 떠난 탭의 본문 기록은 끈다. 안 보는 탭에 디버깅 띠가 남지 않게 하기 위해서다.
    if (captureTabs.includes(tabId)) port.postMessage({ type: "capture", tabId, on: false });
    tabId = tab.id;
    setTitle(tab);
    $("capture").checked = captureTabs.includes(tabId);
    if ($("onlyTab").checked && entries.get(selected)?.tabId !== tabId) {
      selected = null;
      renderDetail();
    }
    rebuild();
  };
  follow();
  chrome.tabs.onActivated.addListener(follow);
  chrome.windows.onFocusChanged.addListener(follow);
  chrome.tabs.onUpdated.addListener((id, _info, tab) => { if (id === tabId) setTitle(tab); });
}
$("filter").oninput = rebuild;
$("onlyTab").onchange = rebuild;
$("capture").onchange = () => port.postMessage({ type: "capture", tabId, on: $("capture").checked });
document.querySelectorAll("#tabs > button").forEach((b) => {
  b.onclick = () => { view = b.dataset.view; renderDetail(); };
});
$("showBlocked").onclick = () => { view = "blocked"; renderDetail(); };
$("blockHost").onclick = () => blockHost(entries.get(selected));
$("blockUrl").onclick = () => blockUrl(entries.get(selected));
$("update").onclick = () => window.open("https://github.com/vmaooam/httpcat#업데이트");
$("find").oninput = find;
$("find").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) showFound(e.shiftKey ? -1 : 1); };
$("findPrev").onclick = () => showFound(-1);
$("findNext").onclick = () => showFound(1);
$("pretty").onchange = renderDetail;
$("copyUrl").onclick = () => {
  // 삽입된 iframe에서는 navigator.clipboard가 막히므로 execCommand를 쓴다.
  const t = el("textarea", entries.get(selected).url);
  document.body.append(t);
  t.select();
  document.execCommand("copy");
  t.remove();
};
$("splitter").onpointerdown = (e) => {
  $("splitter").setPointerCapture(e.pointerId);
  $("splitter").onpointermove = (m) => {
    $("detail").style.height = Math.max(50, Math.min(innerHeight - m.clientY, innerHeight - 90)) + "px";
  };
  $("splitter").onlostpointercapture = () => { $("splitter").onpointermove = null; };
};

connect();
refreshBlocked();
renderDetail();
