import { DEEPSEEK_URL } from "./shared.js";

const NAMESPACE = "deepseek-sidebar-v1";
const frame = document.querySelector("#deepseek-frame");
const pageTitle = document.querySelector("#page-title");
const pageUrl = document.querySelector("#page-url");
const { id: windowId } = await chrome.windows.getCurrent();
const token = crypto.randomUUID();

let port;
let entries = [];
let bridgeReady = false;
let editorAvailable = false;
let inFlight;
let paused = false;
let bridgeTimer;
let pingTimer;
let portRegistered = false;
let selectionTabId;
let frameStarted = false;
let pageRefreshRevision = 0;

function startFrame() {
  if (frameStarted) return;
  frameStarted = true;
  frame.src = DEEPSEEK_URL;
}

function showPage(title, url) {
  pageTitle.textContent = title || "网页信息不可用";
  pageTitle.title = title || "网页信息不可用";
  pageUrl.textContent = url || "";
  pageUrl.title = url || "";
}

function setSelectionTab(tabId) {
  if (portRegistered && port) {
    port.postMessage({ type: "ACTIVE_TAB", tabId: Number.isInteger(tabId) ? tabId : null });
  }
}

async function refreshPageContext() {
  const revision = ++pageRefreshRevision;
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (revision !== pageRefreshRevision) return;
    if (!Number.isInteger(tab?.id)) {
      selectionTabId = undefined;
      showPage("网页信息不可用", "");
      setSelectionTab(null);
      return;
    }
    showPage(tab.title || "受保护页面", tab.url || "");
    if (!/^https?:\/\//i.test(tab.url || "")) {
      selectionTabId = undefined;
      setSelectionTab(null);
      return;
    }
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["selection.js"] });
      if (revision !== pageRefreshRevision) return;
      selectionTabId = tab.id;
      setSelectionTab(tab.id);
    } catch {
      if (revision !== pageRefreshRevision) return;
      selectionTabId = undefined;
      setSelectionTab(null);
    }
  } catch {
    if (revision !== pageRefreshRevision) return;
    selectionTabId = undefined;
    showPage("网页信息不可用", "");
    setSelectionTab(null);
  }
}

chrome.tabs.onActivated.addListener(({ windowId: activatedWindowId }) => {
  if (activatedWindowId === windowId) void refreshPageContext();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab?.windowId === windowId && tab.active &&
      (changeInfo.status === "complete" || changeInfo.url || changeInfo.title)) {
    void refreshPageContext();
  }
});
window.addEventListener("pagehide", () => setSelectionTab(null));

function sendToFrame(message) {
  try {
    frame.contentWindow?.postMessage({ namespace: NAMESPACE, token, ...message }, "https://chat.deepseek.com");
  } catch {}
}

function pause(error) {
  paused = true;
  // Errors are surfaced on Chrome's extension icon, never inside the sidebar.
  port?.postMessage({ type: "ERROR", error });
}

function pingBridge() {
  clearInterval(pingTimer);
  sendToFrame({ type: "PING" });
  // document_idle injection may happen after the iframe's load event.
  pingTimer = setInterval(() => {
    if (bridgeReady) clearInterval(pingTimer);
    else sendToFrame({ type: "PING" });
  }, 500);
}

function deliver() {
  if (!port || !editorAvailable || inFlight || paused || !entries.length) return;
  const entry = entries[0];
  inFlight = { id: entry.id, awaitingStorage: false };
  sendToFrame({ type: "APPEND", id: entry.id, text: entry.text });
  bridgeTimer = setTimeout(() => {
    if (!inFlight || inFlight.id !== entry.id) return;
    inFlight = undefined;
    pause("添加确认超时。请检查输入框：文字已添加时，右键扩展图标清空待添加文字；未添加时选择重试添加。");
  }, 6000);
}

function connect() {
  port = chrome.runtime.connect({ name: "deepseek-sidebar" });
  port.onMessage.addListener((message) => {
    if (message.type === "RETRY") {
      paused = false;
      sendToFrame({ type: "PING" });
      deliver();
      return;
    }
    if (message.type !== "STATE") return;
    portRegistered = true;
    startFrame();
    setSelectionTab(selectionTabId);
    entries = message.entries;
    if (inFlight && !entries.some(({ id }) => id === inFlight.id)) {
      clearTimeout(bridgeTimer);
      inFlight = undefined;
    }
    if (!entries.length) paused = false;
    deliver();
  });
  port.onDisconnect.addListener(() => {
    port = undefined;
    setTimeout(connect, 500);
  });
  port.postMessage({ type: "REGISTER", windowId });
}

window.addEventListener("message", (event) => {
  if (event.origin !== "https://chat.deepseek.com" ||
      event.source !== frame.contentWindow ||
      event.data?.namespace !== NAMESPACE ||
      event.data.token !== token) return;
  const message = event.data;
  if (message.type === "READY") {
    bridgeReady = true;
    editorAvailable = message.editorAvailable === true;
    deliver();
  } else if (message.type === "APPEND_RESULT" && inFlight?.id === message.id) {
    if (message.ok) {
      inFlight.awaitingStorage = true;
      port?.postMessage({ type: "ACK", id: message.id });
    } else {
      clearTimeout(bridgeTimer);
      inFlight = undefined;
      pause(message.error || "未能写入 DeepSeek 输入框。文字已保留，可右键扩展图标重试或清空。");
    }
  }
});

frame.addEventListener("load", () => {
  bridgeReady = false;
  editorAvailable = false;
  if (inFlight) {
    clearTimeout(bridgeTimer);
    inFlight = undefined;
    pause("添加时官网发生跳转。请先检查输入框，再右键扩展图标重试或清空，避免重复添加。");
  }
  pingBridge();
});

connect();
void refreshPageContext();
