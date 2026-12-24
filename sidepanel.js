import { DEEPSEEK_URL, MAX_QUEUE_LENGTH } from "./shared.js";

const NAMESPACE = "deepseek-sidebar-v1";
const deepseekOrigin = new URL(DEEPSEEK_URL).origin;
const noticeSettingKey = "selectionNoticeEnabled";
const captureSettingKey = "selectionAutoAddEnabled";
const frame = document.querySelector("#deepseek-frame");
const pageTitle = document.querySelector("#page-title");
const pageUrl = document.querySelector("#page-url");
const captureToggle = document.querySelector("#capture-toggle");
const noticeToggle = document.querySelector("#notice-toggle");
const { id: windowId } = await chrome.windows.getCurrent();
const token = crypto.randomUUID();

let port;
let entries = [];
let bridgeReady = false;
let portRegistered = false;
let selectionTabId;
let frameStarted = false;
let pageRefreshRevision = 0;
let selectionNoticeEnabled = true;
let selectionAutoAddEnabled = true;
let noticeSettingReady = false;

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

function renderNoticeToggle() {
  noticeToggle.setAttribute("aria-checked", String(selectionNoticeEnabled));
  noticeToggle.querySelector(".setting-state").textContent = selectionNoticeEnabled ? "开" : "关";
  noticeToggle.title = selectionNoticeEnabled ? "关闭划词结果提示" : "开启划词结果提示";
  noticeToggle.disabled = !noticeSettingReady;
  captureToggle.setAttribute("aria-checked", String(selectionAutoAddEnabled));
  captureToggle.querySelector(".setting-state").textContent = selectionAutoAddEnabled ? "开" : "关";
  captureToggle.title = selectionAutoAddEnabled ? "关闭划词自动加入引用" : "开启划词自动加入引用";
  captureToggle.disabled = !noticeSettingReady;
}

function syncNoticeSetting(tabId = selectionTabId) {
  if (!Number.isInteger(tabId)) return;
  void chrome.tabs.sendMessage(tabId, {
    type: "SELECTION_SETTINGS",
    noticeEnabled: selectionNoticeEnabled,
    autoAddEnabled: selectionAutoAddEnabled,
  }).catch(() => {});
}

async function loadNoticeSetting() {
  try {
    const stored = await chrome.storage.local.get([noticeSettingKey, captureSettingKey]);
    selectionNoticeEnabled = stored[noticeSettingKey] !== false;
    selectionAutoAddEnabled = stored[captureSettingKey] !== false;
  } catch {
    selectionNoticeEnabled = true;
    selectionAutoAddEnabled = true;
  }
  noticeSettingReady = true;
  renderNoticeToggle();
  syncNoticeSetting();
}

function toggleSetting(key) {
  const notice = key === noticeSettingKey;
  const previous = notice ? selectionNoticeEnabled : selectionAutoAddEnabled;
  if (notice) selectionNoticeEnabled = !previous;
  else selectionAutoAddEnabled = !previous;
  renderNoticeToggle();
  const enabled = notice ? selectionNoticeEnabled : selectionAutoAddEnabled;
  void chrome.storage.local.set({ [key]: enabled }).catch(() => {
    if (notice) selectionNoticeEnabled = previous;
    else selectionAutoAddEnabled = previous;
    renderNoticeToggle();
  });
  syncNoticeSetting();
}

captureToggle.addEventListener("click", () => toggleSetting(captureSettingKey));
noticeToggle.addEventListener("click", () => toggleSetting(noticeSettingKey));

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || (!changes[noticeSettingKey] && !changes[captureSettingKey])) return;
  if (changes[noticeSettingKey]) selectionNoticeEnabled = changes[noticeSettingKey].newValue !== false;
  if (changes[captureSettingKey]) selectionAutoAddEnabled = changes[captureSettingKey].newValue !== false;
  renderNoticeToggle();
  syncNoticeSetting();
});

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
      syncNoticeSetting(tab.id);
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

function syncQuotes() {
  if (!bridgeReady) return;
  frame.contentWindow?.postMessage({ namespace: NAMESPACE, token, type: "SYNC" }, deepseekOrigin);
}

function connect() {
  port = chrome.runtime.connect({ name: "deepseek-sidebar" });
  port.onMessage.addListener((message) => {
    if (message.type === "RETRY") {
      syncQuotes();
      return;
    }
    if (message.type !== "STATE") return;
    if (!portRegistered) {
      portRegistered = true;
      startFrame();
      setSelectionTab(selectionTabId);
    }
    entries = Array.isArray(message.entries) ? message.entries : [];
    syncQuotes();
  });
  port.onDisconnect.addListener(() => {
    portRegistered = false;
    port = undefined;
    setTimeout(connect, 500);
  });
  port.postMessage({ type: "REGISTER", windowId });
}

window.addEventListener("message", (event) => {
  if (event.origin !== deepseekOrigin || event.source !== frame.contentWindow ||
      event.data?.namespace !== NAMESPACE || event.data.type !== "READY") return;
  bridgeReady = true;
  syncQuotes();
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.origin !== deepseekOrigin ||
      message?.namespace !== NAMESPACE || message.token !== token) return;
  if (message.type === "GET_QUOTES") {
    respond({ entries: entries.map(({ id, text }) => ({ id, text })) });
    return;
  }
  if (message.type === "ERROR" && typeof message.error === "string") {
    port?.postMessage({ type: "ERROR", error: message.error });
    return;
  }
  const ids = message.type === "QUOTE_REMOVE" ? [message.id] :
    message.type === "QUOTES_CONSUMED" ? message.ids : null;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_QUEUE_LENGTH ||
      !ids.every((id) => typeof id === "string" && id.length <= 128)) return;
  const removed = new Set(ids);
  entries = entries.filter(({ id }) => !removed.has(id));
  port?.postMessage(message.type === "QUOTE_REMOVE" ?
    { type: "REMOVE_QUOTE", id: message.id } : { type: "CONSUME_QUOTES", ids });
});

connect();
renderNoticeToggle();
void loadNoticeSetting();
void refreshPageContext();
