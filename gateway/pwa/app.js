const LEGACY_STORAGE_KEY = "otty_pwa_state_v1";
const CONFIG_STORAGE_KEY = "otty_pwa_config_v2";
const CACHE_STORAGE_KEY = "otty_pwa_cache_v2";

const defaultState = {
  activeInstanceKey: "",
  inputMode: "stream", // "stream" (实时流式输入, 默认) | "queue" (排队整发) | "now" (立即插话)
  fontSize: 12,
  wrap: true,
  keypadOpen: false,
  pushBoundInstanceKey: "",
  instances: [],
  cacheByInstance: {},
};

function createInstanceKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `k_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `k_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeInstance(raw, fallbackIndex = 1) {
  const token = String(raw?.token || "").trim();
  const instanceId = String(raw?.instanceId || "").trim();
  const name =
    String(raw?.name || "").trim() ||
    instanceId ||
    `电脑 ${fallbackIndex}`;
  return {
    key: String(raw?.key || "").trim() || createInstanceKey(),
    name,
    token,
    instanceId,
    activeTabId: String(raw?.activeTabId || "").trim(),
    recentCwds: Array.isArray(raw?.recentCwds)
      ? raw.recentCwds.map((c) => String(c || "").trim()).filter(Boolean).slice(0, 6)
      : [],
  };
}

function loadState() {
  const next = {
    ...defaultState,
    instances: [],
    cacheByInstance: {},
  };

  try {
    const rawConfig = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (rawConfig) {
      const parsed = JSON.parse(rawConfig);
      if (["stream", "queue", "now"].includes(parsed.inputMode)) {
        next.inputMode = parsed.inputMode;
      }
      next.fontSize = Number(parsed.fontSize) || 12;
      next.wrap = parsed.wrap !== undefined ? Boolean(parsed.wrap) : true;
      next.pushBoundInstanceKey = String(parsed.pushBoundInstanceKey || "");
      if (Array.isArray(parsed.instances)) {
        next.instances = parsed.instances
          .map((item, idx) => normalizeInstance(item, idx + 1))
          .filter((item) => item.token);
      }
      next.activeInstanceKey = String(parsed.activeInstanceKey || "");
    } else {
      // 无损迁移旧版单实例存储 (otty_pwa_state_v1)
      const rawLegacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (rawLegacy) {
        const legacy = JSON.parse(rawLegacy);
        if (["stream", "queue", "now"].includes(legacy.inputMode)) {
          next.inputMode = legacy.inputMode;
        }
        next.fontSize = Number(legacy.fontSize) || 12;
        next.wrap = legacy.wrap !== undefined ? Boolean(legacy.wrap) : true;
        const legacyToken = String(legacy.token || "").trim();
        const legacyInstanceId = String(legacy.instanceId || "").trim();
        if (legacyToken) {
          const migrated = normalizeInstance(
            {
              name: legacyInstanceId || "默认电脑",
              token: legacyToken,
              instanceId: legacyInstanceId,
              activeTabId: legacy.activeTabId || "",
              recentCwds: legacy.recentCwds || [],
            },
            1
          );
          next.instances.push(migrated);
          next.activeInstanceKey = migrated.key;
          next.cacheByInstance[migrated.key] = {
            tabs: Array.isArray(legacy.tabs) ? legacy.tabs : [],
            screens: legacy.screens && typeof legacy.screens === "object" ? legacy.screens : {},
          };
        }
      }
    }
  } catch {
    // Ignore corrupt config
  }

  try {
    const rawCache = localStorage.getItem(CACHE_STORAGE_KEY);
    if (rawCache) {
      const parsedCache = JSON.parse(rawCache);
      if (parsedCache && typeof parsedCache.byInstance === "object") {
        next.cacheByInstance = { ...next.cacheByInstance, ...parsedCache.byInstance };
      }
    }
  } catch {
    // Ignore corrupt cache
  }

  if (next.instances.length) {
    if (!next.instances.some((i) => i.key === next.activeInstanceKey)) {
      next.activeInstanceKey = next.instances[0].key;
    }
  } else {
    next.activeInstanceKey = "";
  }
  next.keypadOpen = false;
  return next;
}

const state = loadState();
let ws = null;
let wsReconnectTimer = null;
let pollTimer = null;
let toastTimer = null;
let stickToBottom = true;
let loadingHistory = false;
let switchEpoch = 0;
let editingInstanceKey = "";
const connModeByInstance = {};

// In-memory per-instance+tab input & synced state so page reloads never re-send stale text
const inputByKey = {};
const syncedByKey = {};
let isComposing = false;
let streamTimer = null;
let streamInFlight = false;
let pendingFlushSubmit = false;

// 语音输入：识别结果作为“草稿”填入输入框，草稿存在期间暂停流式同步（与流式输入互斥），
// 用户修改后点发送才一次性写入终端。
const voiceDraftByKey = {};
let voiceTranscribing = false;

const el = {
  btnOpenDrawer: document.getElementById("btn-open-drawer"),
  headerCenter: document.getElementById("header-center"),
  connDot: document.getElementById("conn-dot"),
  connDotSidebar: document.getElementById("conn-dot-sidebar"),
  connLabel: document.getElementById("conn-label"),
  tabCountBadge: document.getElementById("tab-count-badge"),
  sidebarTabCount: document.getElementById("sidebar-tab-count"),
  activeStateDot: document.getElementById("active-state-dot"),
  activeTitle: document.getElementById("active-title"),
  activeSubtitle: document.getElementById("active-subtitle"),
  btnHeaderWrap: document.getElementById("btn-header-wrap"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnSettings: document.getElementById("btn-settings"),
  viewport: document.getElementById("screen-viewport"),
  historyBar: document.getElementById("history-bar"),
  btnLoadMore: document.getElementById("btn-load-more"),
  emptyState: document.getElementById("empty-state"),
  emptyDesc: document.getElementById("empty-desc"),
  btnEmptySetup: document.getElementById("btn-empty-setup"),
  terminalCard: document.getElementById("terminal-card"),
  screenLines: document.getElementById("screen-lines"),
  btnScrollBottom: document.getElementById("btn-scroll-bottom"),
  keypadDrawer: document.getElementById("keypad-drawer"),
  awaitingBanner: document.getElementById("awaiting-banner"),
  keyBar: document.getElementById("key-bar"),
  btnToggleKeys: document.getElementById("btn-toggle-keys"),
  composerPill: document.getElementById("composer-pill"),
  voiceOverlay: document.getElementById("voice-overlay"),
  voiceZoneUp: document.getElementById("voice-zone-up"),
  voiceZoneDown: document.getElementById("voice-zone-down"),
  voiceTimer: document.getElementById("voice-timer"),
  voiceHint: document.getElementById("voice-hint"),
  voiceActions: document.getElementById("voice-actions"),
  btnVoiceCancel: document.getElementById("btn-voice-cancel"),
  btnVoiceDone: document.getElementById("btn-voice-done"),
  skillWheelLayer: document.getElementById("skill-wheel-layer"),
  skillWheelBackdrop: document.getElementById("skill-wheel-backdrop"),
  skillWheel: document.getElementById("skill-wheel"),
  skillWheelRing: document.getElementById("skill-wheel-ring"),
  skillWheelItems: document.getElementById("skill-wheel-items"),
  skillWheelVoice: document.getElementById("skill-wheel-voice"),
  skillWheelNavHud: document.getElementById("skill-wheel-nav-hud"),
  skillWheelNavText: document.getElementById("skill-wheel-nav-text"),
  btnDelivery: document.getElementById("btn-delivery"),
  btnVoice: document.getElementById("btn-voice"),
  btnVoiceHold: document.getElementById("btn-voice-hold"),
  msgInput: document.getElementById("msg-input"),
  btnSend: document.getElementById("btn-send"),
  toast: document.getElementById("toast"),
  drawerTabs: document.getElementById("drawer-tabs"),
  instanceSwitcher: document.getElementById("instance-switcher"),
  instanceChips: document.getElementById("instance-chips"),
  btnAddInstance: document.getElementById("btn-add-instance"),
  tabListCards: document.getElementById("tab-list-cards"),
  btnNewTab: document.getElementById("btn-new-tab"),
  modalNewTab: document.getElementById("modal-new-tab"),
  inputCwd: document.getElementById("input-cwd"),
  recentCwds: document.getElementById("recent-cwds"),
  inputCommand: document.getElementById("input-command"),
  inputTitle: document.getElementById("input-title"),
  btnCreateTab: document.getElementById("btn-create-tab"),
  modalSettings: document.getElementById("modal-settings"),
  btnWrap: document.getElementById("btn-wrap"),
  btnCloseTab: document.getElementById("btn-close-tab"),
  btnOpenOtty: document.getElementById("btn-open-otty"),
  btnPushToggle: document.getElementById("btn-push-toggle"),
  btnPushTest: document.getElementById("btn-push-test"),
  pushStatusHint: document.getElementById("push-status-hint"),
  fontsizeGroup: document.getElementById("fontsize-group"),
  btnSettingsAddInstance: document.getElementById("btn-settings-add-instance"),
  instanceManageList: document.getElementById("instance-manage-list"),
  modalInstance: document.getElementById("modal-instance"),
  modalInstanceTitle: document.getElementById("modal-instance-title"),
  inputInstName: document.getElementById("input-inst-name"),
  inputInstToken: document.getElementById("input-inst-token"),
  inputInstId: document.getElementById("input-inst-id"),
  btnDeleteInstance: document.getElementById("btn-delete-instance"),
  btnSaveInstance: document.getElementById("btn-save-instance"),
};

function currentInstance() {
  if (!state.instances.length) return null;
  return (
    state.instances.find((inst) => inst.key === state.activeInstanceKey) ||
    state.instances[0]
  );
}

function getInstanceByKey(key) {
  return state.instances.find((inst) => inst.key === key) || null;
}

function ensureInstanceCache(instKey) {
  if (!instKey) return { tabs: [], screens: {} };
  if (!state.cacheByInstance[instKey]) {
    state.cacheByInstance[instKey] = { tabs: [], screens: {} };
  }
  const cache = state.cacheByInstance[instKey];
  if (!Array.isArray(cache.tabs)) cache.tabs = [];
  if (!cache.screens || typeof cache.screens !== "object") cache.screens = {};
  return cache;
}

function activeToken() {
  return currentInstance()?.token || "";
}

function activeInstanceId() {
  return currentInstance()?.instanceId || "";
}

function activeTabId() {
  return currentInstance()?.activeTabId || "";
}

function setActiveTabId(tabId, instKey = state.activeInstanceKey) {
  const inst = getInstanceByKey(instKey);
  if (inst) inst.activeTabId = tabId || "";
}

function activeTabs(instKey = state.activeInstanceKey) {
  return instKey ? ensureInstanceCache(instKey).tabs : [];
}

function activeScreens(instKey = state.activeInstanceKey) {
  return instKey ? ensureInstanceCache(instKey).screens : {};
}

function tabScopeKey(tabId, instKey = state.activeInstanceKey) {
  return `${instKey || ""}:${tabId || ""}`;
}

function maskToken(token) {
  if (!token) return "";
  if (token.length <= 12) return `${token.slice(0, 4)}…`;
  return `${token.slice(0, 8)}…${token.slice(-4)}`;
}

function saveConfig() {
  try {
    localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify({
        activeInstanceKey: state.activeInstanceKey,
        inputMode: state.inputMode,
        fontSize: state.fontSize,
        wrap: state.wrap,
        keypadOpen: state.keypadOpen,
        pushBoundInstanceKey: state.pushBoundInstanceKey,
        instances: state.instances.map((inst) => ({
          key: inst.key,
          name: inst.name,
          token: inst.token,
          instanceId: inst.instanceId,
          activeTabId: inst.activeTabId,
          recentCwds: (inst.recentCwds || []).slice(0, 6),
        })),
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function saveCache() {
  try {
    const trimmed = {};
    state.instances.forEach((inst) => {
      const entry = state.cacheByInstance[inst.key];
      if (!entry) return;
      const screens = {};
      const activeId = inst.activeTabId;
      // 仅持久化每个实例当前活跃 Tab 最近 120 行，防止多实例撑爆 localStorage 配额
      if (activeId && entry.screens?.[activeId]) {
        const sc = entry.screens[activeId];
        screens[activeId] = {
          lines: Array.isArray(sc.lines) ? sc.lines.slice(-120) : [],
          nextBefore: sc.nextBefore || null,
          hasMore: Boolean(sc.hasMore),
          capturedAt: sc.capturedAt,
        };
      }
      trimmed[inst.key] = {
        tabs: Array.isArray(entry.tabs) ? entry.tabs : [],
        screens,
      };
    });
    localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify({ byInstance: trimmed }));
  } catch {
    // Ignore cache storage quota errors; config is stored separately
  }
}

function saveState() {
  saveConfig();
  saveCache();
}

function importHashCredentials() {
  if (!location.hash || location.hash.length < 2) return null;
  const params = new URLSearchParams(location.hash.slice(1));
  const token = (params.get("token") || "").trim();
  const instance = (params.get("instance") || "").trim();
  const name = (params.get("name") || "").trim();
  if (!token) return null;

  let toastMsg = "";
  const existing = state.instances.find((inst) => inst.token === token);
  if (existing) {
    if (instance && !existing.instanceId) existing.instanceId = instance;
    if (name && (existing.name === "默认电脑" || existing.name === existing.instanceId)) {
      existing.name = name;
    }
    state.activeInstanceKey = existing.key;
    toastMsg = `已切换到「${existing.name}」`;
  } else {
    const created = normalizeInstance(
      {
        name: name || instance || `电脑 ${state.instances.length + 1}`,
        token,
        instanceId: instance,
      },
      state.instances.length + 1
    );
    state.instances.push(created);
    state.activeInstanceKey = created.key;
    toastMsg = `已添加并切换到「${created.name}」`;
  }
  saveConfig();
  history.replaceState(null, "", location.pathname + location.search);
  return toastMsg;
}

function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  el.toast.textContent = message;
  el.toast.classList.toggle("error", isError);
  el.toast.classList.remove("hidden");
  toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 2200);
}

function setConnectionStatus(mode, label, instKey = state.activeInstanceKey) {
  if (instKey) {
    connModeByInstance[instKey] = mode;
  }
  if (instKey && instKey !== state.activeInstanceKey) return;
  el.connDot.className = `conn-dot ${mode}`;
  if (el.connDotSidebar) el.connDotSidebar.className = `conn-dot ${mode}`;
  el.connLabel.textContent = label;
  renderInstances();
}

function apiBasePath(inst = currentInstance()) {
  const id = (inst?.instanceId || "").trim();
  // 相对路径：页面在 /、/otty 或任何反代前缀下都能正确解析
  return id ? `i/${encodeURIComponent(id)}/api/v1` : "api/v1";
}

async function apiRequest(
  path,
  { method = "GET", params = null, body = null, instance = null } = {}
) {
  const inst = instance || currentInstance();
  const token = inst?.token || "";
  if (!token) {
    throw new Error("请先添加电脑实例并配置 Token");
  }
  const url = new URL(apiBasePath(inst) + path, location.href);
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      if (v !== null && v !== undefined && v !== "") url.searchParams.set(k, v);
    });
  }
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== null) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : null,
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = { detail: await res.text() };
  }
  if (!res.ok) {
    throw new Error(payload?.detail || `HTTP ${res.status}`);
  }
  return payload;
}

function currentTab() {
  const inst = currentInstance();
  if (!inst) return null;
  return activeTabs(inst.key).find((t) => t.id === inst.activeTabId) || null;
}

function shouldStreamTab(tab) {
  if (!tab || !tab.writable || tab.protected || tab.agent_state === "awaiting") {
    return false;
  }
  return state.inputMode === "stream";
}

const STATE_TEXT = {
  idle: "🟢 空闲",
  processing: "🟡 执行中",
  awaiting: "🟠 待确认",
  starting: "🔵 启动中",
  unknown: "⚪ 未知",
};

function tabDisplayName(tab) {
  return tab.title || tab.agent || (tab.cwd ? tab.cwd.split("/").pop() : tab.id);
}

function formatMobileTerminalLines(lines) {
  if (window.innerWidth >= 768) {
    return lines.join("\n");
  }
  return lines
    .map((line) => line.replace(/[─━═]{28,}/g, "────────────────────────"))
    .join("\n");
}

function applyDisplayPrefs() {
  document.documentElement.style.setProperty("--screen-font-size", `${state.fontSize}px`);
  el.screenLines.classList.toggle("wrap", state.wrap);
  el.screenLines.classList.toggle("nowrap", !state.wrap);
  el.btnWrap.classList.toggle("active", state.wrap);
  el.btnWrap.textContent = state.wrap ? "自动折行：开" : "横向滚动：开";
  if (el.btnHeaderWrap) {
    el.btnHeaderWrap.classList.toggle("active", state.wrap);
    el.btnHeaderWrap.textContent = state.wrap ? "自动折行" : "横向滚动";
  }

  const modeLabels = {
    stream: "⚡ 流式",
    queue: "📦 排队",
    now: "🔥 插话",
  };
  el.btnDelivery.textContent = modeLabels[state.inputMode] || "⚡ 流式";
  el.btnDelivery.classList.toggle("stream", state.inputMode === "stream");
  el.btnDelivery.classList.toggle("now", state.inputMode === "now");

  el.fontsizeGroup.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.size) === state.fontSize);
  });
}

function applyScreenPage(tabId, page, instKey = state.activeInstanceKey) {
  if (!instKey) return;
  const cache = ensureInstanceCache(instKey);
  cache.screens[tabId] = {
    lines: page.lines || [],
    nextBefore: page.nextBefore || null,
    hasMore: Boolean(page.hasMore),
    capturedAt: page.captured_at,
  };
  const tab = cache.tabs.find((t) => t.id === tabId);
  if (tab && page.agent_state !== undefined) {
    tab.agent_state = page.agent_state;
    if (page.agent) tab.agent = page.agent;
    if (instKey === state.activeInstanceKey) renderTabs();
  }
  if (instKey === state.activeInstanceKey && tabId === activeTabId()) {
    renderScreen();
  }
  saveCache();
}

function computeStreamDiff(synced, target) {
  const a = Array.from(synced);
  const b = Array.from(target);
  let common = 0;
  const minLen = Math.min(a.length, b.length);
  while (common < minLen && a[common] === b[common]) {
    common++;
  }
  return {
    backspaces: a.length - common,
    text: b.slice(common).join(""),
  };
}

function scheduleStreamSync(immediate = false) {
  clearTimeout(streamTimer);
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !shouldStreamTab(active)) return;
  if (voiceDraftByKey[tabScopeKey(active.id, inst.key)]) return;
  if (isComposing && !immediate) return;
  streamTimer = setTimeout(
    () => {
      pumpStreamQueue();
    },
    immediate ? 0 : 50
  );
}

async function pumpStreamQueue() {
  if (streamInFlight) return;
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !active || !active.writable || active.protected) return;
  const instKey = inst.key;
  const tabId = active.id;
  const scopeKey = tabScopeKey(tabId, instKey);
  const epoch = switchEpoch;

  streamInFlight = true;
  try {
    while (true) {
      if (epoch !== switchEpoch) break;
      const isCurrentTarget = instKey === state.activeInstanceKey && tabId === activeTabId();
      const currentSynced = syncedByKey[scopeKey] || "";
      const target = isCurrentTarget ? el.msgInput.value : inputByKey[scopeKey] || "";
      const { backspaces, text } = computeStreamDiff(currentSynced, target);
      const shouldSubmit = pendingFlushSubmit && isCurrentTarget;

      // 语音草稿未发送前不做实时同步
      if (voiceDraftByKey[scopeKey] && !shouldSubmit) {
        break;
      }

      if (backspaces === 0 && !text && !shouldSubmit) {
        break;
      }

      pendingFlushSubmit = false;
      stickToBottom = true;
      const page = await apiRequest(`/tabs/${encodeURIComponent(tabId)}/type`, {
        method: "POST",
        instance: inst,
        body: {
          backspaces,
          text,
          submit: shouldSubmit,
          settle_ms: 85,
          limit: 60,
        },
      });
      if (epoch !== switchEpoch) break;

      if (shouldSubmit) {
        syncedByKey[scopeKey] = "";
        inputByKey[scopeKey] = "";
        delete voiceDraftByKey[scopeKey];
        if (instKey === state.activeInstanceKey && tabId === activeTabId()) {
          el.msgInput.value = "";
          autoResizeInput();
        }
        applyScreenPage(tabId, page, instKey);
        setTimeout(() => {
          if (epoch === switchEpoch) fetchLatestScreen(tabId);
        }, 350);
        setTimeout(() => {
          if (epoch === switchEpoch) fetchTabs();
        }, 900);
        break;
      } else {
        syncedByKey[scopeKey] = target;
        applyScreenPage(tabId, page, instKey);
      }

      if (isComposing) break;
    }
  } catch (err) {
    pendingFlushSubmit = false;
    if (epoch === switchEpoch) {
      showToast(err.message, true);
    }
  } finally {
    streamInFlight = false;
  }
}

async function closeTabById(tab) {
  const inst = currentInstance();
  if (!inst || !tab || tab.protected) return;
  if (!confirm(`确定关闭会话 "${tabDisplayName(tab)}" 吗？`)) return;
  const epoch = switchEpoch;
  const instKey = inst.key;
  try {
    await apiRequest(`/tabs/${encodeURIComponent(tab.id)}`, { method: "DELETE", instance: inst });
    const cache = ensureInstanceCache(instKey);
    delete cache.screens[tab.id];
    const scopeKey = tabScopeKey(tab.id, instKey);
    delete inputByKey[scopeKey];
    delete syncedByKey[scopeKey];
    delete voiceDraftByKey[scopeKey];
    if (inst.activeTabId === tab.id) {
      inst.activeTabId = "";
    }
    if (epoch !== switchEpoch) return;
    el.modalSettings.classList.add("hidden");
    await fetchTabs();
    showToast("已关闭会话");
  } catch (err) {
    if (epoch === switchEpoch) showToast(err.message, true);
  }
}

function renderInstances() {
  if (!el.instanceChips) return;
  el.instanceChips.innerHTML = "";

  if (!state.instances.length) {
    const hint = document.createElement("span");
    hint.className = "instance-empty-hint";
    hint.textContent = "未配置电脑实例，点右侧 ＋ 添加";
    el.instanceChips.appendChild(hint);
    return;
  }

  state.instances.forEach((inst) => {
    const isActive = inst.key === state.activeInstanceKey;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `instance-chip${isActive ? " active" : ""}`;
    chip.title = isActive
      ? `${inst.name}（当前实例，点击管理）`
      : `切换到 ${inst.name}`;

    const dot = document.createElement("span");
    const mode = isActive ? connModeByInstance[inst.key] || "offline" : "";
    dot.className = `instance-chip-dot${mode ? ` ${mode}` : ""}`;

    const label = document.createElement("span");
    label.className = "instance-chip-name";
    label.textContent = inst.name;

    chip.append(dot, label);
    chip.addEventListener("click", () => {
      if (inst.key === state.activeInstanceKey) {
        openInstanceModal(inst.key);
      } else {
        switchInstance(inst.key);
      }
    });
    el.instanceChips.appendChild(chip);
  });
}

function renderInstanceManageList() {
  if (!el.instanceManageList) return;
  el.instanceManageList.innerHTML = "";

  if (!state.instances.length) {
    const empty = document.createElement("div");
    empty.className = "instance-manage-empty";
    empty.textContent = "尚未添加任何电脑实例，点击右上角「＋ 添加实例」开始连接。";
    el.instanceManageList.appendChild(empty);
    return;
  }

  state.instances.forEach((inst) => {
    const isActive = inst.key === state.activeInstanceKey;
    const card = document.createElement("div");
    card.className = `instance-manage-card${isActive ? " active" : ""}`;

    const info = document.createElement("div");
    info.className = "instance-manage-info";

    const titleRow = document.createElement("div");
    titleRow.className = "instance-manage-title";
    const titleText = document.createElement("span");
    titleText.className = "instance-manage-title-text";
    titleText.textContent = inst.name;
    titleRow.appendChild(titleText);
    if (isActive) {
      const badge = document.createElement("span");
      badge.className = "instance-active-badge";
      badge.textContent = "当前";
      titleRow.appendChild(badge);
    }

    const meta = document.createElement("div");
    meta.className = "instance-manage-meta";
    meta.textContent = [maskToken(inst.token), inst.instanceId].filter(Boolean).join(" · ");

    info.append(titleRow, meta);

    const actions = document.createElement("div");
    actions.className = "instance-manage-actions";

    if (!isActive) {
      const btnUse = document.createElement("button");
      btnUse.type = "button";
      btnUse.className = "instance-mini-btn primary";
      btnUse.textContent = "切换";
      btnUse.addEventListener("click", () => {
        el.modalSettings.classList.add("hidden");
        switchInstance(inst.key);
      });
      actions.appendChild(btnUse);
    }

    const btnShare = document.createElement("button");
    btnShare.type = "button";
    btnShare.className = "instance-mini-btn";
    btnShare.textContent = "链接";
    btnShare.title = "复制一键导入链接";
    btnShare.addEventListener("click", () => copyInstanceShareLink(inst));
    actions.appendChild(btnShare);

    const btnEdit = document.createElement("button");
    btnEdit.type = "button";
    btnEdit.className = "instance-mini-btn";
    btnEdit.textContent = "编辑";
    btnEdit.addEventListener("click", () => openInstanceModal(inst.key));
    actions.appendChild(btnEdit);

    card.append(info, actions);
    el.instanceManageList.appendChild(card);
  });
}

function renderTabs() {
  renderInstances();
  const inst = currentInstance();
  const tabs = activeTabs();
  const countStr = String(tabs.length || 0);
  el.tabCountBadge.textContent = countStr;
  if (el.sidebarTabCount) el.sidebarTabCount.textContent = countStr;

  if (inst && tabs.length && !tabs.some((t) => t.id === inst.activeTabId)) {
    const preferred = tabs.find((t) => t.agent && !t.protected) || tabs[0];
    inst.activeTabId = preferred.id;
  }

  const curTabId = activeTabId();
  el.tabListCards.innerHTML = "";
  tabs.forEach((tab, idx) => {
    const card = document.createElement("div");
    card.role = "button";
    card.tabIndex = 0;
    card.className = `task-card${tab.id === curTabId ? " active" : ""}`;

    const main = document.createElement("div");
    main.className = "task-card-main";

    const title = document.createElement("div");
    title.className = "task-card-title";
    title.textContent = `${idx + 1}. ${tabDisplayName(tab)}${tab.protected ? " 🔒" : ""}`;

    const meta = document.createElement("div");
    meta.className = "task-card-meta";
    const shortCwd = tab.cwd ? tab.cwd.split("/").slice(-2).join("/") : "";
    meta.textContent = [tab.agent || "Shell", shortCwd].filter(Boolean).join(" · ");

    main.append(title, meta);

    const right = document.createElement("div");
    right.className = "task-card-right";

    const statusPill = document.createElement("span");
    statusPill.className = "task-status-pill";
    const tabEffectiveState = tab.agent_state || (tab.agent ? "idle" : "");
    statusPill.textContent =
      STATE_TEXT[tabEffectiveState] || (tab.protected ? "宿主" : "终端");
    right.appendChild(statusPill);

    if (!tab.protected) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "task-close-btn";
      closeBtn.title = "关闭此会话";
      closeBtn.textContent = "✕";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeTabById(tab);
      });
      right.appendChild(closeBtn);
    }

    card.append(main, right);
    card.addEventListener("click", () => {
      el.drawerTabs.classList.remove("drawer-open");
      selectTab(tab.id);
    });
    el.tabListCards.appendChild(card);
  });

  const active = currentTab();
  const showInstPrefix = inst && state.instances.length > 1;
  if (!active) {
    el.activeStateDot.className = "state-dot";
    el.activeTitle.textContent = inst ? (tabs.length ? tabDisplayName(tabs[0]) : "暂无会话") : "未连接";
    el.activeSubtitle.textContent = inst
      ? showInstPrefix
        ? `${inst.name} · 点击新建会话开始工作`
        : "点击新建会话开始工作"
      : "点击右上角 ⚙ 添加电脑实例";
    el.keypadDrawer.classList.add("hidden");
    el.msgInput.disabled = true;
    if (el.btnVoice) el.btnVoice.disabled = true;
    if (el.btnVoiceHold) el.btnVoiceHold.disabled = true;
    setVoiceMode(false);
    el.btnSend.disabled = true;
    el.msgInput.placeholder = inst ? "暂无可用会话" : "请先添加电脑实例";
    updateSkillWheelMeta();
    return;
  }

  const activeEffectiveState = active.agent_state || (active.agent ? "idle" : "");
  el.activeStateDot.className = `state-dot ${activeEffectiveState}`;
  el.activeTitle.textContent = tabDisplayName(active);
  const shortDir = window.innerWidth >= 768
    ? active.cwd || ""
    : active.cwd
      ? active.cwd.split("/").pop()
      : "";
  const stateLabel =
    STATE_TEXT[activeEffectiveState] || (active.protected ? "宿主保护" : "终端");
  el.activeSubtitle.textContent = [
    showInstPrefix ? inst.name : "",
    active.agent || "Shell",
    shortDir,
    stateLabel,
  ]
    .filter(Boolean)
    .join(" · ");

  const isAwaiting = active.agent_state === "awaiting";
  el.awaitingBanner.classList.toggle("hidden", !isAwaiting);
  const showKeypad = isAwaiting || state.keypadOpen;
  el.keypadDrawer.classList.toggle("hidden", !showKeypad);
  el.btnToggleKeys.classList.toggle("active", showKeypad);

  const canInput = active.writable && !isAwaiting && !voiceTranscribing;
  el.msgInput.disabled = !canInput;
  if (el.btnVoice) el.btnVoice.disabled = !canInput;
  if (el.btnVoiceHold) el.btnVoiceHold.disabled = !canInput;
  el.btnSend.disabled = !canInput;
  if (!canInput && !voiceTranscribing && !voiceRec && !voicePress) {
    setVoiceMode(false);
  }
  if (voiceTranscribing) {
    el.msgInput.placeholder = "⏳ 正在识别...";
  } else if (active.protected) {
    el.msgInput.placeholder = "宿主受保护";
  } else if (!active.writable) {
    el.msgInput.placeholder = "只读";
  } else if (isAwaiting) {
    el.msgInput.placeholder = "请点上方按键回应";
  } else {
    el.msgInput.placeholder = "输入指令...";
  }
  updateSkillWheelMeta();
}

function isNearBottom() {
  const { scrollTop, scrollHeight, clientHeight } = el.viewport;
  return scrollHeight - scrollTop - clientHeight < 42;
}

function scrollToBottom() {
  el.viewport.scrollTop = el.viewport.scrollHeight;
  stickToBottom = true;
  el.btnScrollBottom.classList.add("hidden");
}

function renderScreen() {
  const inst = currentInstance();
  if (!inst || !inst.token) {
    el.emptyState.classList.remove("hidden");
    el.emptyDesc.textContent = "添加一个或多个电脑实例长 Token，即可在电脑或手机上自由切换管理全部 Agent 会话。";
    el.terminalCard.classList.add("hidden");
    el.historyBar.classList.add("hidden");
    return;
  }
  const active = currentTab();
  if (!active) {
    el.emptyState.classList.remove("hidden");
    el.emptyDesc.textContent = `当前实例「${inst.name}」没有打开的会话，点击左上角菜单新建一个。`;
    el.terminalCard.classList.add("hidden");
    el.historyBar.classList.add("hidden");
    return;
  }

  el.emptyState.classList.add("hidden");
  el.terminalCard.classList.remove("hidden");
  const entry = activeScreens()[active.id];
  const lines = entry?.lines || [];
  el.screenLines.textContent = lines.length
    ? formatMobileTerminalLines(lines)
    : "（正在读取终端画面...）";
  el.historyBar.classList.toggle("hidden", !entry?.hasMore);
  if (el.btnLoadMore) {
    el.btnLoadMore.textContent = loadingHistory ? "⏳ 正在加载更早记录..." : "↑ 上滑或点击加载更早记录";
  }
  if (stickToBottom) {
    scrollToBottom();
  }
  // PC 大屏下若首次加载的 120 行内容高度不足以撑出滚动条，且仍有历史记录，自动补载一页
  if (entry?.hasMore && !loadingHistory) {
    requestAnimationFrame(() => {
      if (
        entry?.hasMore &&
        !loadingHistory &&
        el.viewport.clientHeight > 0 &&
        el.viewport.scrollHeight <= el.viewport.clientHeight + 80
      ) {
        loadMoreHistory();
      }
    });
  }
}

async function selectTab(tabId) {
  const inst = currentInstance();
  if (!inst) return;
  if (voicePress || voiceRec) {
    abortActiveVoice();
  } else {
    setVoiceMode(false);
  }
  const prev = inst.activeTabId;
  if (prev) {
    inputByKey[tabScopeKey(prev, inst.key)] = el.msgInput.value;
  }
  inst.activeTabId = tabId;
  el.msgInput.value = inputByKey[tabScopeKey(tabId, inst.key)] || "";
  autoResizeInput();
  stickToBottom = true;
  renderTabs();
  renderScreen();
  saveState();
  await fetchLatestScreen(tabId);
}

function disconnectWebSocket() {
  clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // Ignore
    }
    ws = null;
  }
}

function switchInstance(targetKey, { silent = false } = {}) {
  const prevInst = currentInstance();
  if (prevInst && prevInst.activeTabId) {
    inputByKey[tabScopeKey(prevInst.activeTabId, prevInst.key)] = el.msgInput.value;
  }

  // 安全中断正在进行的语音录音，防止识别结果跨实例写入
  if (voicePress || voiceRec) {
    abortActiveVoice();
  } else {
    setVoiceMode(false);
  }

  switchEpoch += 1;
  clearTimeout(streamTimer);
  pendingFlushSubmit = false;
  loadingHistory = false;
  disconnectWebSocket();

  const target = getInstanceByKey(targetKey);
  state.activeInstanceKey = target ? target.key : "";

  const nextTabId = target?.activeTabId || "";
  el.msgInput.value = target && nextTabId ? inputByKey[tabScopeKey(nextTabId, target.key)] || "" : "";
  if (el.inputCwd) el.inputCwd.value = "";
  if (el.inputTitle) el.inputTitle.value = "";
  autoResizeInput();
  stickToBottom = true;
  saveConfig();

  if (!target) {
    setConnectionStatus("offline", "未配置实例", "");
    renderTabs();
    renderScreen();
    renderInstanceManageList();
    return;
  }

  setConnectionStatus("offline", `正在连接 ${target.name}...`, target.key);
  renderTabs();
  renderScreen();
  renderInstanceManageList();
  connectWebSocket();
  fetchTabs();
  if (!silent) {
    showToast(`已切换到「${target.name}」`);
  }
}

async function fetchTabs() {
  const inst = currentInstance();
  if (!inst || !inst.token) return;
  const epoch = switchEpoch;
  const instKey = inst.key;
  try {
    const data = await apiRequest("/tabs", { instance: inst });
    if (epoch !== switchEpoch) return;
    const cache = ensureInstanceCache(instKey);
    cache.tabs = data.tabs || [];
    if (el.connDot.classList.contains("offline")) {
      setConnectionStatus("http", "在线", instKey);
    }
    cache.tabs
      .map((t) => t.cwd)
      .filter(Boolean)
      .forEach((c) => {
        if (!inst.recentCwds.includes(c)) inst.recentCwds.unshift(c);
      });
    inst.recentCwds = inst.recentCwds.slice(0, 6);
    renderTabs();
    renderScreen();
    saveState();
    if (inst.activeTabId) {
      await fetchLatestScreen(inst.activeTabId);
    }
  } catch (err) {
    if (epoch !== switchEpoch) return;
    setConnectionStatus("offline", "连接失败", instKey);
    showToast(err.message, true);
  }
}

async function fetchLatestScreen(tabId = activeTabId()) {
  const inst = currentInstance();
  if (!inst || !inst.token || !tabId) return;
  const epoch = switchEpoch;
  const instKey = inst.key;
  try {
    const page = await apiRequest(`/tabs/${encodeURIComponent(tabId)}/screen`, {
      params: { limit: 120 },
      instance: inst,
    });
    if (epoch !== switchEpoch) return;
    applyScreenPage(tabId, page, instKey);
  } catch (err) {
    if (epoch !== switchEpoch) return;
    showToast(err.message, true);
  }
}

async function loadMoreHistory() {
  if (loadingHistory) return;
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !active) return;
  const entry = activeScreens(inst.key)[active.id];
  if (!entry?.hasMore || !entry?.nextBefore) return;
  const epoch = switchEpoch;
  loadingHistory = true;
  if (el.btnLoadMore) {
    el.btnLoadMore.textContent = "⏳ 正在加载更早记录...";
  }
  const prevHeight = el.viewport.scrollHeight;
  const prevTop = el.viewport.scrollTop;
  try {
    const page = await apiRequest(`/tabs/${encodeURIComponent(active.id)}/screen`, {
      params: { limit: 120, before: entry.nextBefore },
      instance: inst,
    });
    if (epoch !== switchEpoch) return;
    entry.lines = [...(page.lines || []), ...entry.lines];
    entry.nextBefore = page.nextBefore || null;
    entry.hasMore = Boolean(page.hasMore);
    stickToBottom = false;
    renderScreen();
    const applyScrollOffset = () => {
      if (epoch !== switchEpoch) return;
      const addedHeight = el.viewport.scrollHeight - prevHeight;
      if (addedHeight > 0) {
        el.viewport.scrollTop = addedHeight + Math.max(prevTop, 0);
      }
    };
    applyScrollOffset();
    requestAnimationFrame(applyScrollOffset);
  } catch (err) {
    if (epoch !== switchEpoch) return;
    showToast(err.message, true);
    await fetchLatestScreen(active.id);
  } finally {
    if (epoch === switchEpoch) {
      loadingHistory = false;
      if (el.btnLoadMore) {
        el.btnLoadMore.textContent = "↑ 上滑或点击加载更早记录";
      }
    }
  }
}

async function sendMessage() {
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !active) return;
  const instKey = inst.key;
  const scopeKey = tabScopeKey(active.id, instKey);
  const text = el.msgInput.value;
  const synced = syncedByKey[scopeKey] || "";

  if (shouldStreamTab(active) || synced.length > 0) {
    if (!text && !synced) return;
    pendingFlushSubmit = true;
    await pumpStreamQueue();
    return;
  }

  if (!text.trim()) return;
  const epoch = switchEpoch;
  el.btnSend.disabled = true;
  try {
    const delivery = state.inputMode === "now" ? "now" : "queue";
    await apiRequest(`/tabs/${encodeURIComponent(active.id)}/messages`, {
      method: "POST",
      instance: inst,
      body: { text, delivery },
    });
    inputByKey[scopeKey] = "";
    syncedByKey[scopeKey] = "";
    delete voiceDraftByKey[scopeKey];
    if (epoch !== switchEpoch) return;
    el.msgInput.value = "";
    autoResizeInput();
    stickToBottom = true;
    saveState();
    showToast("已发送");
    setTimeout(() => {
      if (epoch === switchEpoch) fetchLatestScreen(active.id);
    }, 300);
    setTimeout(() => {
      if (epoch === switchEpoch) fetchTabs();
    }, 900);
  } catch (err) {
    if (epoch !== switchEpoch) return;
    showToast(err.message, true);
    await fetchTabs();
  } finally {
    if (epoch === switchEpoch) renderTabs();
  }
}

async function sendKey(keyName) {
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !active) return;
  if (!active.writable) {
    showToast("当前会话不可写入", true);
    return;
  }
  const epoch = switchEpoch;
  const scopeKey = tabScopeKey(active.id, inst.key);
  if (navigator.vibrate) navigator.vibrate(10);
  try {
    await apiRequest(`/tabs/${encodeURIComponent(active.id)}/keys`, {
      method: "POST",
      instance: inst,
      body: { keys: [keyName] },
    });
    if (epoch !== switchEpoch) return;
    if (["Enter", "Ctrl+C"].includes(keyName)) {
      syncedByKey[scopeKey] = "";
      inputByKey[scopeKey] = "";
      delete voiceDraftByKey[scopeKey];
      el.msgInput.value = "";
      autoResizeInput();
    } else if (keyName === "Backspace") {
      const chars = Array.from(el.msgInput.value);
      chars.pop();
      const next = chars.join("");
      el.msgInput.value = next;
      inputByKey[scopeKey] = next;
      syncedByKey[scopeKey] = next;
      autoResizeInput();
    }
    stickToBottom = true;
    setTimeout(() => {
      if (epoch === switchEpoch) fetchLatestScreen(active.id);
    }, 100);
    setTimeout(() => {
      if (epoch === switchEpoch) fetchTabs();
    }, 600);
  } catch (err) {
    if (epoch === switchEpoch) showToast(err.message, true);
  }
}

function connectWebSocket() {
  disconnectWebSocket();
  const inst = currentInstance();
  if (!inst || !inst.token) {
    setConnectionStatus("offline", "未配置实例", "");
    return;
  }
  const epoch = switchEpoch;
  const instKey = inst.key;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const id = (inst.instanceId || "").trim();
  // 相对路径解析，配合 /、/otty 或反代前缀均可
  const wsPath = id ? `i/${encodeURIComponent(id)}/ws` : "ws/client";
  const wsUrl = new URL(wsPath, location.href);
  wsUrl.protocol = proto;
  wsUrl.searchParams.set("token", inst.token);
  const url = wsUrl.toString();

  let socket;
  try {
    socket = new WebSocket(url);
    ws = socket;
  } catch {
    return;
  }

  socket.onopen = () => {
    if (epoch !== switchEpoch || socket !== ws) return;
    setConnectionStatus("online", "实时已连接", instKey);
  };

  socket.onmessage = (event) => {
    if (epoch !== switchEpoch || socket !== ws) return;
    try {
      const msg = JSON.parse(event.data);
      const cache = ensureInstanceCache(instKey);
      if (msg.type === "connected" && Array.isArray(msg.tabs)) {
        cache.tabs = msg.tabs;
        renderTabs();
        renderScreen();
      } else if (msg.type === "event" && msg.event === "tabs.updated" && Array.isArray(msg.tabs)) {
        const prevActive = currentTab();
        cache.tabs = msg.tabs;
        const nextActive = currentTab();
        renderTabs();
        if (
          nextActive &&
          (!prevActive ||
            prevActive.agent_state !== nextActive.agent_state ||
            prevActive.process !== nextActive.process)
        ) {
          fetchLatestScreen(nextActive.id);
        }
      } else if (msg.type === "event" && msg.event === "agent.offline") {
        setConnectionStatus("offline", "本地电脑离线", instKey);
        showToast(`${inst.name} 已断开`, true);
      } else if (msg.type === "event" && msg.event === "agent.online") {
        setConnectionStatus("online", "实时已连接", instKey);
        fetchTabs();
      }
    } catch {
      // Ignore malformed frame
    }
  };

  socket.onclose = () => {
    if (socket === ws) ws = null;
    if (epoch !== switchEpoch) return;
    if (activeToken()) {
      wsReconnectTimer = setTimeout(() => {
        if (epoch === switchEpoch) connectWebSocket();
      }, 3500);
    }
  };
}

function startBackgroundLoop() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.hidden || !activeToken() || streamInFlight || loadingHistory || !stickToBottom) return;
    const active = currentTab();
    if (!active) return;
    if (
      active.agent_state === "processing" ||
      active.agent_state === "starting" ||
      !ws ||
      ws.readyState !== WebSocket.OPEN
    ) {
      fetchLatestScreen(active.id);
    }
  }, 2000);
}

function autoResizeInput() {
  if (!el.msgInput.value) {
    el.msgInput.style.height = "30px";
    return;
  }
  el.msgInput.style.height = "30px";
  el.msgInput.style.height = `${Math.min(el.msgInput.scrollHeight, 110)}px`;
}

function openDrawerTabs() {
  if (window.innerWidth >= 768) return;
  renderTabs();
  el.drawerTabs.classList.add("drawer-open");
}

function openSettingsModal() {
  applyDisplayPrefs();
  renderInstanceManageList();
  refreshPushUiState();
  el.modalSettings.classList.remove("hidden");
}

function openInstanceModal(editKey = "") {
  editingInstanceKey = editKey || "";
  const existing = editingInstanceKey ? getInstanceByKey(editingInstanceKey) : null;
  if (el.modalInstanceTitle) {
    el.modalInstanceTitle.textContent = existing ? "编辑电脑实例" : "添加电脑实例";
  }
  el.inputInstName.value = existing ? existing.name : "";
  el.inputInstToken.value = existing ? existing.token : "";
  el.inputInstId.value = existing ? existing.instanceId : "";
  el.btnDeleteInstance?.classList.toggle("hidden", !existing);
  el.btnSaveInstance.textContent = existing ? "保存" : "添加并连接";
  el.modalInstance.classList.remove("hidden");
}

function saveInstanceFromModal() {
  const token = el.inputInstToken.value.trim();
  const instanceId = el.inputInstId.value.trim();
  const rawName = el.inputInstName.value.trim();
  if (!token) {
    showToast("请粘贴实例长 Token", true);
    el.inputInstToken.focus();
    return;
  }

  let targetKey = "";
  if (editingInstanceKey) {
    const existing = getInstanceByKey(editingInstanceKey);
    if (!existing) return;
    const duplicate = state.instances.find(
      (item) => item.key !== existing.key && item.token === token
    );
    if (duplicate) {
      showToast(`该 Token 已存在于实例「${duplicate.name}」`, true);
      return;
    }
    const tokenChanged = existing.token !== token || existing.instanceId !== instanceId;
    existing.name = rawName || instanceId || existing.name;
    existing.token = token;
    existing.instanceId = instanceId;
    targetKey = existing.key;
    saveConfig();
    el.modalInstance.classList.add("hidden");
    renderInstances();
    renderInstanceManageList();
    renderTabs();
    if (existing.key === state.activeInstanceKey) {
      if (tokenChanged) {
        switchInstance(existing.key, { silent: true });
      }
      showToast(`已更新「${existing.name}」`);
    } else {
      showToast(`已保存「${existing.name}」`);
    }
    return;
  }

  // 新增模式：若相同 Token 已存在，更新备注并直接切换过去
  const dup = state.instances.find((item) => item.token === token);
  if (dup) {
    if (rawName) dup.name = rawName;
    if (instanceId) dup.instanceId = instanceId;
    targetKey = dup.key;
  } else {
    const created = normalizeInstance(
      {
        name: rawName || instanceId || `电脑 ${state.instances.length + 1}`,
        token,
        instanceId,
      },
      state.instances.length + 1
    );
    state.instances.push(created);
    targetKey = created.key;
  }

  saveConfig();
  el.modalInstance.classList.add("hidden");
  el.modalSettings.classList.add("hidden");
  switchInstance(targetKey);
}

function deleteInstanceByKey(key) {
  const inst = getInstanceByKey(key);
  if (!inst) return;
  if (!confirm(`确定删除实例「${inst.name}」吗？（不会影响本地电脑运行）`)) return;

  const wasActive = inst.key === state.activeInstanceKey;
  state.instances = state.instances.filter((item) => item.key !== key);
  delete state.cacheByInstance[key];
  delete connModeByInstance[key];
  if (state.pushBoundInstanceKey === key) {
    state.pushBoundInstanceKey = "";
  }
  const prefix = `${key}:`;
  [inputByKey, syncedByKey, voiceDraftByKey].forEach((store) => {
    Object.keys(store).forEach((k) => {
      if (k.startsWith(prefix)) delete store[k];
    });
  });

  el.modalInstance.classList.add("hidden");
  if (wasActive) {
    const nextKey = state.instances[0]?.key || "";
    switchInstance(nextKey, { silent: true });
  } else {
    saveState();
    renderInstances();
    renderInstanceManageList();
    renderTabs();
  }
  showToast(`已删除「${inst.name}」`);
}

function copyInstanceShareLink(inst) {
  if (!inst?.token) return;
  const params = new URLSearchParams();
  params.set("token", inst.token);
  if (inst.instanceId) params.set("instance", inst.instanceId);
  if (inst.name) params.set("name", inst.name);
  const url = `${location.origin}${location.pathname}#${params.toString()}`;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard
      .writeText(url)
      .then(() => showToast(`已复制「${inst.name}」导入链接`))
      .catch(() => showToast("复制失败，请手动复制 Token", true));
  } else {
    showToast("当前浏览器不支持自动复制", true);
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArrayEquals(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

let pushSubscribed = false;
let pushBoundElsewhere = false;

function setPushHint(text, kind = "") {
  if (!el.pushStatusHint) return;
  el.pushStatusHint.textContent = text || "";
  el.pushStatusHint.className = `field-hint${kind ? ` ${kind}` : ""}`;
}

async function ensureServiceWorkerReady() {
  const swPath = location.pathname.startsWith("/otty") ? "/otty/sw.js" : "/sw.js";
  let reg = await navigator.serviceWorker.register(swPath, { scope: "/" });
  if (reg.active) return reg;
  const worker = reg.installing || reg.waiting;
  if (worker) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3500);
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated" || reg.active) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }
  return reg;
}

async function refreshPushUiState() {
  if (!el.btnPushToggle) return;
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    pushSubscribed = false;
    pushBoundElsewhere = false;
    el.btnPushToggle.classList.remove("active");
    el.btnPushToggle.textContent = "🔕 开启空闲通知";
    setPushHint(
      "💡 当前环境不支持直接弹窗：iPhone 请先点 Safari 底部分享 →「添加到主屏幕」，从主屏幕图标打开后即可开启锁屏推送。"
    );
    return;
  }
  const inst = currentInstance();
  let localSub = null;
  try {
    const reg = await ensureServiceWorkerReady();
    if (reg && reg.pushManager) {
      localSub = await reg.pushManager.getSubscription();
    }
  } catch {
    // Ignore
  }
  let serverStatus = null;
  if (inst?.token) {
    try {
      serverStatus = await apiRequest("/push/status", { instance: inst });
    } catch {
      // Ignore
    }
  }

  let keyMatches = true;
  if (localSub?.options?.applicationServerKey && serverStatus?.publicKey) {
    try {
      const localKey = new Uint8Array(localSub.options.applicationServerKey);
      const serverKey = urlBase64ToUint8Array(serverStatus.publicKey);
      keyMatches = uint8ArrayEquals(localKey, serverKey);
    } catch {
      keyMatches = true;
    }
  }

  pushBoundElsewhere = Boolean(localSub && serverStatus?.publicKey && !keyMatches);
  pushSubscribed = Boolean(localSub && serverStatus?.enabled && keyMatches);

  el.btnPushToggle.classList.toggle("active", pushSubscribed);
  if (pushSubscribed) {
    el.btnPushToggle.textContent = "🔔 已开启空闲通知";
    setPushHint(
      `✅ 已为「${inst?.name || "当前实例"}」开启：当 Agent 从忙碌变为空闲（或等待确认）时将推送通知。`,
      "ok"
    );
  } else if (pushBoundElsewhere) {
    const boundInst = getInstanceByKey(state.pushBoundInstanceKey);
    const boundLabel = boundInst ? `「${boundInst.name}」` : "其他实例";
    el.btnPushToggle.textContent = "🔁 切换通知到此实例";
    setPushHint(
      `当前浏览器的推送通知已绑定到${boundLabel}（单域名浏览器仅支持一个推送密钥），点击上方按钮可切换到「${inst?.name || "当前实例"}」。`
    );
  } else {
    el.btnPushToggle.textContent = "🔕 开启空闲通知";
    setPushHint("点击上方「开启空闲通知」授权系统通知权限。");
  }
}

async function togglePushNotifications() {
  const inst = currentInstance();
  if (!inst || !inst.token) {
    setPushHint("请先在下方添加电脑实例并配置 Token", "error");
    showToast("请先添加电脑实例", true);
    return;
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    const msg = "iOS 必须先点底部分享 →「添加到主屏幕」，从桌面图标打开后才能开启系统通知";
    setPushHint(msg, "error");
    showToast(msg, true);
    return;
  }

  el.btnPushToggle.disabled = true;
  el.btnPushToggle.textContent = "⏳ 正在处理...";
  setPushHint("正在请求系统通知权限与注册推送服务...");

  try {
    // 关键：在 iOS WebKit 中，Notification.requestPermission() 必须在点击事件里第一时间调用，
    // 否则在经过其它异步 await 后，系统会丢弃用户手势上下文导致不弹出授权框！
    if (!pushSubscribed && Notification.permission !== "granted") {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        const msg = "未授予通知权限，请在系统设置中允许此应用的通知";
        setPushHint(msg, "error");
        showToast(msg, true);
        return;
      }
    }

    const reg = await ensureServiceWorkerReady();
    const existing = reg.pushManager ? await reg.pushManager.getSubscription() : null;

    if (pushSubscribed) {
      const ep = existing ? existing.endpoint : null;
      if (existing) {
        await existing.unsubscribe().catch(() => {});
      }
      await apiRequest("/push/unsubscribe", {
        method: "POST",
        instance: inst,
        body: { endpoint: ep },
      });
      pushSubscribed = false;
      pushBoundElsewhere = false;
      if (state.pushBoundInstanceKey === inst.key) {
        state.pushBoundInstanceKey = "";
        saveConfig();
      }
      setPushHint("已关闭空闲消息推送。");
      showToast("已关闭空闲消息推送");
      return;
    }

    const st = await apiRequest("/push/status", { instance: inst });
    if (!st?.publicKey) {
      throw new Error("未获取到服务端 VAPID 公钥（请确认本地 Otty Server 在线）");
    }
    if (existing) {
      await existing.unsubscribe().catch(() => {});
    }
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(st.publicKey),
    });
    await apiRequest("/push/subscribe", {
      method: "POST",
      instance: inst,
      body: sub.toJSON(),
    });
    pushSubscribed = true;
    pushBoundElsewhere = false;
    state.pushBoundInstanceKey = inst.key;
    saveConfig();
    setPushHint(`✅ 已为「${inst.name}」开启：当 Agent 从忙碌变为空闲时将推送通知。`, "ok");
    showToast(`✅ 已为「${inst.name}」开启空闲推送`);
  } catch (err) {
    setPushHint(`开启通知失败：${err.message}`, "error");
    showToast(`开启通知失败：${err.message}`, true);
  } finally {
    el.btnPushToggle.disabled = false;
    el.btnPushToggle.classList.toggle("active", pushSubscribed);
    el.btnPushToggle.textContent = pushSubscribed
      ? "🔔 已开启空闲通知"
      : pushBoundElsewhere
        ? "🔁 切换通知到此实例"
        : "🔕 开启空闲通知";
  }
}

async function sendTestPushNotification() {
  const inst = currentInstance();
  if (!inst || !inst.token) {
    showToast("请先添加电脑实例", true);
    return;
  }
  if (!pushSubscribed) {
    showToast("请先点击左侧开启当前实例的空闲通知", true);
    return;
  }
  el.btnPushTest.disabled = true;
  try {
    await apiRequest("/push/test", { method: "POST", instance: inst, body: {} });
    showToast("已发送测试通知");
  } catch (err) {
    showToast(`发送测试通知失败：${err.message}`, true);
  } finally {
    el.btnPushTest.disabled = false;
  }
}

function openNewTabModal() {
  const inst = currentInstance();
  if (!inst || !inst.token) {
    openInstanceModal();
    return;
  }
  el.drawerTabs.classList.remove("drawer-open");
  const active = currentTab();
  const recent = inst.recentCwds || [];
  if (!el.inputCwd.value && (active?.cwd || recent[0])) {
    el.inputCwd.value = active?.cwd || recent[0] || "";
  }
  el.recentCwds.innerHTML = "";
  recent.slice(0, 5).forEach((cwd) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip-btn";
    chip.textContent = cwd.split("/").slice(-2).join("/") || cwd;
    chip.addEventListener("click", () => {
      el.inputCwd.value = cwd;
    });
    el.recentCwds.appendChild(chip);
  });
  el.modalNewTab.classList.remove("hidden");
}

// Event bindings
el.btnOpenDrawer.addEventListener("click", openDrawerTabs);
el.headerCenter.addEventListener("click", openDrawerTabs);
el.btnSettings.addEventListener("click", openSettingsModal);
el.btnEmptySetup.addEventListener("click", () => openInstanceModal());
el.btnAddInstance?.addEventListener("click", () => openInstanceModal());
el.btnSettingsAddInstance?.addEventListener("click", () => openInstanceModal());
el.btnSaveInstance?.addEventListener("click", saveInstanceFromModal);
el.btnDeleteInstance?.addEventListener("click", () => {
  if (editingInstanceKey) deleteInstanceByKey(editingInstanceKey);
});
el.btnNewTab.addEventListener("click", openNewTabModal);

el.drawerTabs.addEventListener("click", (e) => {
  if (e.target === el.drawerTabs) el.drawerTabs.classList.remove("drawer-open");
});

[el.modalNewTab, el.modalSettings, el.modalInstance].filter(Boolean).forEach((backdrop) => {
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) backdrop.classList.add("hidden");
  });
});

document.querySelectorAll("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById(btn.dataset.close)?.classList.add("hidden");
  });
});

el.btnToggleKeys.addEventListener("click", () => {
  state.keypadOpen = !state.keypadOpen;
  renderTabs();
  saveConfig();
});

el.fontsizeGroup.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.fontSize = Number(btn.dataset.size) || 12;
    applyDisplayPrefs();
    saveConfig();
  });
});

document.querySelectorAll("[data-cmd]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("[data-cmd]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    el.inputCommand.value = btn.dataset.cmd;
  });
});

el.btnCreateTab.addEventListener("click", async () => {
  const inst = currentInstance();
  if (!inst) return;
  const cwd = el.inputCwd.value.trim();
  const command = el.inputCommand.value.trim();
  const title = el.inputTitle.value.trim();
  if (!cwd) {
    showToast("请填写宿主机目录路径 cwd", true);
    return;
  }
  const epoch = switchEpoch;
  el.btnCreateTab.disabled = true;
  try {
    const body = { cwd };
    if (command) body.command = command;
    if (title) body.title = title;
    const created = await apiRequest("/tabs", { method: "POST", instance: inst, body });
    if (!inst.recentCwds.includes(cwd)) inst.recentCwds.unshift(cwd);
    inst.recentCwds = inst.recentCwds.slice(0, 6);
    if (epoch !== switchEpoch) return;
    el.modalNewTab.classList.add("hidden");
    el.inputTitle.value = "";
    inst.activeTabId = created.id;
    await fetchTabs();
    showToast("已启动新会话");
  } catch (err) {
    if (epoch === switchEpoch) showToast(err.message, true);
  } finally {
    el.btnCreateTab.disabled = false;
  }
});

function toggleWrap() {
  state.wrap = !state.wrap;
  applyDisplayPrefs();
  saveState();
}

el.btnWrap.addEventListener("click", toggleWrap);
if (el.btnHeaderWrap) {
  el.btnHeaderWrap.addEventListener("click", toggleWrap);
}

el.btnRefresh.addEventListener("click", () => {
  stickToBottom = true;
  fetchTabs();
  showToast("已刷新");
});

el.btnCloseTab.addEventListener("click", () => {
  closeTabById(currentTab());
});

if (el.btnOpenOtty) {
  el.btnOpenOtty.addEventListener("click", async () => {
    const tab = currentTab();
    if (!tab) {
      showToast("请先选择一个会话");
      return;
    }
    try {
      const data = await apiRequest(`/tabs/${encodeURIComponent(tab.id)}/link`, {
        params: { last_command: "true" },
      });
      if (!data || !data.url) {
        showToast("未获取到 Otty 跳转链接");
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(data.url).catch(() => {});
      }
      el.modalSettings.classList.add("hidden");
      window.location.href = data.url;
      showToast("已触发 Otty 跳转（链接已复制）");
    } catch (err) {
      showToast(`获取链接失败: ${err.message || "未知错误"}`);
    }
  });
}

if (el.btnPushToggle) {
  el.btnPushToggle.addEventListener("click", togglePushNotifications);
}
if (el.btnPushTest) {
  el.btnPushTest.addEventListener("click", sendTestPushNotification);
}

el.btnLoadMore.addEventListener("click", loadMoreHistory);

let lastViewportScrollTop = 0;
let touchPullStartY = null;

el.viewport.addEventListener("scroll", () => {
  const currentTop = el.viewport.scrollTop;
  const scrollingUp = currentTop < lastViewportScrollTop;
  lastViewportScrollTop = currentTop;

  const wasStuck = stickToBottom;
  stickToBottom = isNearBottom();
  el.btnScrollBottom.classList.toggle("hidden", stickToBottom);
  if (stickToBottom && !wasStuck && !scrollingUp && activeTabId()) {
    fetchLatestScreen(activeTabId());
    return;
  }
  if (currentTop <= 140 && (scrollingUp || !stickToBottom)) {
    loadMoreHistory();
  }
});

// 手机端：在顶部继续下拉（手指往下滑）或上滑到顶部时自动加载历史记录
el.viewport.addEventListener(
  "touchstart",
  (e) => {
    if (e.touches.length === 1) {
      touchPullStartY = e.touches[0].clientY;
    }
  },
  { passive: true }
);

el.viewport.addEventListener(
  "touchmove",
  (e) => {
    if (touchPullStartY === null || e.touches.length !== 1) return;
    const pullDownDelta = e.touches[0].clientY - touchPullStartY;
    if (pullDownDelta > 16 && el.viewport.scrollTop <= 140) {
      touchPullStartY = e.touches[0].clientY;
      loadMoreHistory();
    }
  },
  { passive: true }
);

el.viewport.addEventListener(
  "touchend",
  () => {
    touchPullStartY = null;
  },
  { passive: true }
);

el.viewport.addEventListener(
  "wheel",
  (e) => {
    if (e.deltaY < 0 && el.viewport.scrollTop <= 140) {
      loadMoreHistory();
    }
  },
  { passive: true }
);

el.btnScrollBottom.addEventListener("click", () => {
  scrollToBottom();
  if (activeTabId()) fetchLatestScreen(activeTabId());
});

el.keyBar.querySelectorAll("[data-key]").forEach((btn) => {
  btn.addEventListener("click", () => sendKey(btn.dataset.key));
});

el.btnDelivery.addEventListener("click", () => {
  const order = ["stream", "queue", "now"];
  const nextIdx = (order.indexOf(state.inputMode) + 1) % order.length;
  state.inputMode = order[nextIdx];
  applyDisplayPrefs();
  renderTabs();
  saveState();
  const tips = {
    stream: "⚡ 流式输入：边打字边同步到终端",
    queue: "📦 排队模式：写完点发送再放入队列",
    now: "🔥 插话模式：点发送立即打断/引导 Agent",
  };
  showToast(tips[state.inputMode]);
});

el.msgInput.addEventListener("compositionstart", () => {
  isComposing = true;
});

el.msgInput.addEventListener("compositionend", () => {
  isComposing = false;
  const tabId = activeTabId();
  if (tabId) {
    inputByKey[tabScopeKey(tabId)] = el.msgInput.value;
  }
  scheduleStreamSync(true);
});

el.msgInput.addEventListener("input", () => {
  autoResizeInput();
  const tabId = activeTabId();
  if (tabId) {
    const scopeKey = tabScopeKey(tabId);
    inputByKey[scopeKey] = el.msgInput.value;
    // 清空语音草稿后恢复实时流式同步
    if (!el.msgInput.value) delete voiceDraftByKey[scopeKey];
  }
  scheduleStreamSync(false);
});

el.msgInput.addEventListener("keydown", (e) => {
  if (isComposing) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  } else if (
    ["ArrowUp", "ArrowDown", "Tab"].includes(e.key) &&
    el.msgInput.value.startsWith("/")
  ) {
    e.preventDefault();
    const keyMap = { ArrowUp: "Up", ArrowDown: "Down", Tab: "Tab" };
    sendKey(keyMap[e.key]);
  }
});

el.btnSend.addEventListener("click", sendMessage);

// ---------------------------------------------------------------------------
// 语音输入：微信式切换交互
// 1. 点击麦克风按钮 → 输入框切换为大尺寸胶囊按钮「按住 说话」
// 2. 按住胶囊按钮说话，上滑取消，松手立即切回输入框并将识别文本拼接到已有内容末尾
// 3. 轻点胶囊按钮可进入免持录音模式，完成后同样切回输入框并拼接，支持反复拼接
// 录音在浏览器内编码为 16kHz 单声道 WAV，经鉴权的 /api/v1/asr 接口识别
// ---------------------------------------------------------------------------
const VOICE_SAMPLE_RATE = 16000;
const VOICE_MAX_MS = 60000;
const VOICE_MIN_MS = 400;
const VOICE_TAP_MS = 280;
const VOICE_TAP_MOVE_PX = 20;
const VOICE_CANCEL_DISTANCE = 60;
const VOICE_WHEEL_SLIDE_DISTANCE = 52;
const VOICE_PERM_DELAY_MS = 1500;

let voiceMode = false;
let voiceRec = null;
let voicePress = null;

function setVoiceMode(enabled) {
  const next = Boolean(enabled);
  if (voiceMode === next) return;
  voiceMode = next;
  el.composerPill.classList.toggle("voice-mode", voiceMode);
  el.btnVoiceHold?.classList.toggle("hidden", !voiceMode);
  el.btnVoice?.classList.toggle("active", voiceMode);
  el.btnVoice?.querySelector(".icon-mic")?.classList.toggle("hidden", voiceMode);
  el.btnVoice?.querySelector(".icon-keyboard")?.classList.toggle("hidden", !voiceMode);
  if (el.btnVoice) {
    el.btnVoice.setAttribute("aria-label", voiceMode ? "切回文字输入" : "切换语音输入");
    el.btnVoice.title = voiceMode ? "切回文字输入" : "点击切换到语音输入";
  }
  if (voiceMode) {
    try {
      el.msgInput.blur();
    } catch {
      // Ignore
    }
  } else {
    autoResizeInput();
  }
}

function updateVoiceUi(phase, { wheelMode = false } = {}) {
  const isWheel = Boolean(wheelMode || voicePress?.wheelMode);
  el.composerPill.classList.remove("recording", "cancel");
  el.btnVoice?.classList.remove("recording", "cancel");
  el.btnVoiceHold?.classList.remove("recording", "cancel");
  el.skillWheelVoice?.classList.remove("recording", "send", "cancel");
  el.voiceOverlay.classList.remove("cancel", "hands-free", "send", "wheel-voice");
  el.voiceActions?.classList.add("hidden");
  el.voiceZoneUp?.classList.add("hidden");
  el.voiceZoneDown?.classList.add("hidden");

  if (isWheel && phase !== "idle") {
    el.voiceOverlay.classList.add("wheel-voice");
    el.voiceZoneUp?.classList.remove("hidden");
    el.voiceZoneDown?.classList.remove("hidden");
    if (phase === "send") {
      el.skillWheelVoice?.classList.add("send");
      el.voiceOverlay.classList.add("send");
      el.voiceHint.textContent = "松开 直接发送";
    } else if (phase === "cancel") {
      el.skillWheelVoice?.classList.add("cancel");
      el.voiceOverlay.classList.add("cancel");
      el.voiceHint.textContent = "松开 取消录音";
    } else {
      el.skillWheelVoice?.classList.add("recording");
      el.voiceHint.textContent = "松开 填入草稿";
    }
    el.voiceOverlay.classList.remove("hidden");
    return;
  }

  if (phase === "recording") {
    el.composerPill.classList.add("recording");
    el.btnVoice?.classList.add("recording");
    el.btnVoiceHold?.classList.add("recording");
    if (el.btnVoiceHold) el.btnVoiceHold.textContent = "松开 结束";
    el.voiceHint.textContent = "松开 识别，上滑 取消";
    el.voiceOverlay.classList.remove("hidden");
  } else if (phase === "hands-free") {
    el.composerPill.classList.add("recording");
    el.btnVoice?.classList.add("recording");
    el.btnVoiceHold?.classList.add("recording");
    if (el.btnVoiceHold) el.btnVoiceHold.textContent = "点击 完成识别";
    el.voiceHint.textContent = "免持录音中，说完点击完成";
    el.voiceOverlay.classList.add("hands-free");
    el.voiceActions?.classList.remove("hidden");
    el.voiceOverlay.classList.remove("hidden");
  } else if (phase === "cancel") {
    el.composerPill.classList.add("cancel");
    el.btnVoice?.classList.add("cancel");
    el.btnVoiceHold?.classList.add("cancel");
    if (el.btnVoiceHold) el.btnVoiceHold.textContent = "松开 取消";
    el.voiceHint.textContent = "松开手指，取消发送";
    el.voiceOverlay.classList.add("cancel");
    el.voiceOverlay.classList.remove("hidden");
  } else {
    if (el.btnVoiceHold) el.btnVoiceHold.textContent = "按住 说话";
    el.voiceOverlay.classList.add("hidden");
  }
}

function formatVoiceTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

async function startVoiceRecording() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast("当前环境不支持录音（需 HTTPS 访问）", true);
    return null;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    showToast("当前浏览器不支持录音", true);
    return null;
  }
  const ctx = new AudioCtx();
  ctx.resume().catch(() => {});
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch {
    ctx.close().catch(() => {});
    showToast("无法使用麦克风，请在浏览器中允许录音权限", true);
    return null;
  }
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const rec = {
    ctx,
    stream,
    source,
    processor,
    chunks: [],
    inputRate: ctx.sampleRate,
    startedAt: Date.now(),
    timer: null,
  };
  processor.onaudioprocess = (e) => {
    rec.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  source.connect(processor);
  processor.connect(ctx.destination);
  return rec;
}

function stopVoiceRecording(rec) {
  clearInterval(rec.timer);
  try {
    rec.processor.disconnect();
    rec.source.disconnect();
  } catch {
    // Ignore
  }
  rec.stream.getTracks().forEach((t) => t.stop());
  rec.ctx.close().catch(() => {});
}

function downsampleBuffer(chunks, inputRate, outputRate) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  if (inputRate === outputRate) return merged;
  const ratio = inputRate / outputRate;
  const outLen = Math.floor(total / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(Math.floor((i + 1) * ratio), total);
    let sum = 0;
    for (let j = start; j < end; j++) sum += merged[j];
    out[i] = end > start ? sum / (end - start) : merged[start] || 0;
  }
  return out;
}

function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (pos, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(pos + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let pos = 44;
  for (let i = 0; i < samples.length; i++, pos += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

function bytesToBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function joinVoiceText(base, addition) {
  if (!base) return addition;
  if (!addition) return base;
  if (/\s$/.test(base) || /^\s/.test(addition)) return base + addition;
  const cjkEnd = /[\u4e00-\u9fff，。！？；：、（）《》【】“”‘’]$/.test(base);
  const cjkStart = /^[\u4e00-\u9fff，。！？；：、（）《》【】“”‘’]/.test(addition);
  return base + (cjkEnd && cjkStart ? "" : " ") + addition;
}

function applyVoiceResult(instKey, tabId, text) {
  const scopeKey = tabScopeKey(tabId, instKey);
  const isCurrentTarget = instKey === state.activeInstanceKey && tabId === activeTabId();
  const base = isCurrentTarget ? el.msgInput.value : inputByKey[scopeKey] || "";
  const next = joinVoiceText(base, text);
  voiceDraftByKey[scopeKey] = true;
  inputByKey[scopeKey] = next;
  if (isCurrentTarget) {
    el.msgInput.value = next;
    autoResizeInput();
    el.msgInput.scrollTop = el.msgInput.scrollHeight;
  }
}

function abortActiveVoice() {
  voicePress = null;
  const rec = voiceRec;
  voiceRec = null;
  if (rec) stopVoiceRecording(rec);
  updateVoiceUi("idle");
  setVoiceMode(false);
}

async function sendVoiceTextDirectly(instKey, tabId, text) {
  const inst = getInstanceByKey(instKey);
  const tab = inst ? activeTabs(instKey).find((t) => t.id === tabId) : null;
  if (!inst || !tab || !tab.writable) {
    applyVoiceResult(instKey, tabId, text);
    showToast("当前会话不可直接发送，已填入草稿", true);
    return;
  }
  if (tab.agent_state === "awaiting") {
    applyVoiceResult(instKey, tabId, text);
    showToast("Agent 正在等待确认，已填入草稿", true);
    return;
  }
  const scopeKey = tabScopeKey(tabId, instKey);
  const isCurrentTarget = instKey === state.activeInstanceKey && tabId === activeTabId();
  const existing = isCurrentTarget ? el.msgInput.value : inputByKey[scopeKey] || "";
  const combined = joinVoiceText(existing, text);
  const synced = syncedByKey[scopeKey] || "";
  const epoch = switchEpoch;
  try {
    if (shouldStreamTab(tab) || synced.length > 0) {
      const { backspaces, text: delta } = computeStreamDiff(synced, combined);
      const page = await apiRequest(`/tabs/${encodeURIComponent(tabId)}/type`, {
        method: "POST",
        instance: inst,
        body: {
          backspaces,
          text: delta,
          submit: true,
          settle_ms: 85,
          limit: 60,
        },
      });
      syncedByKey[scopeKey] = "";
      inputByKey[scopeKey] = "";
      delete voiceDraftByKey[scopeKey];
      if (isCurrentTarget) {
        el.msgInput.value = "";
        autoResizeInput();
      }
      applyScreenPage(tabId, page, instKey);
    } else {
      const delivery = state.inputMode === "now" ? "now" : "queue";
      await apiRequest(`/tabs/${encodeURIComponent(tabId)}/messages`, {
        method: "POST",
        instance: inst,
        body: { text: combined, delivery },
      });
      syncedByKey[scopeKey] = "";
      inputByKey[scopeKey] = "";
      delete voiceDraftByKey[scopeKey];
      if (isCurrentTarget) {
        el.msgInput.value = "";
        autoResizeInput();
      }
    }
    stickToBottom = true;
    showToast("已语音发送");
    setTimeout(() => {
      if (epoch === switchEpoch) fetchLatestScreen(tabId);
    }, 350);
    setTimeout(() => {
      if (epoch === switchEpoch) fetchTabs();
    }, 900);
  } catch (err) {
    applyVoiceResult(instKey, tabId, text);
    showToast(`直接发送失败，已保留为草稿：${err.message}`, true);
  }
}

async function finishVoice(cancelled, { directSend = false } = {}) {
  const press = voicePress;
  voicePress = null;
  const rec = voiceRec;
  voiceRec = null;
  if (!rec) {
    updateVoiceUi("idle");
    setVoiceMode(false);
    return;
  }
  stopVoiceRecording(rec);
  const duration = Date.now() - rec.startedAt;
  // 松开/结束录音后立即切回文字输入框，方便查看并反复拼接
  setVoiceMode(false);
  if (cancelled) {
    updateVoiceUi("idle");
    showToast("已取消语音输入");
    return;
  }
  if (duration < VOICE_MIN_MS) {
    updateVoiceUi("idle");
    showToast("说话时间太短", true);
    return;
  }

  const instKey = press?.instanceKey || state.activeInstanceKey;
  const inst = getInstanceByKey(instKey);
  const tabId = press?.tabId || activeTabId();
  voiceTranscribing = true;
  el.composerPill.classList.add("transcribing");
  updateVoiceUi("idle");
  renderTabs();
  showToast(directSend ? "⏳ 正在识别并发送..." : "⏳ 正在识别...");
  try {
    const samples = downsampleBuffer(rec.chunks, rec.inputRate, VOICE_SAMPLE_RATE);
    const wav = encodeWav(samples, VOICE_SAMPLE_RATE);
    const result = await apiRequest("/asr", {
      method: "POST",
      instance: inst,
      body: { audio: bytesToBase64(wav), format: "wav", sample_rate: VOICE_SAMPLE_RATE },
    });
    const text = (result?.text || "").trim();
    if (!text) {
      showToast("没有识别到内容，请再说一次", true);
    } else if (directSend) {
      await sendVoiceTextDirectly(instKey, tabId, text);
    } else {
      applyVoiceResult(instKey, tabId, text);
      showToast("已填入草稿，可修改或继续语音");
    }
  } catch (err) {
    showToast(`语音识别失败：${err.message}`, true);
  } finally {
    voiceTranscribing = false;
    el.composerPill.classList.remove("transcribing");
    renderTabs();
  }
}

function attachVoiceRecTimer(rec) {
  rec.timer = setInterval(() => {
    const elapsed = Date.now() - rec.startedAt;
    el.voiceTimer.textContent = formatVoiceTime(elapsed);
    if (elapsed >= VOICE_MAX_MS) {
      showToast("已达到 60 秒上限，自动识别");
      finishVoice(false, { directSend: voicePress?.wheelAction === "send" });
    }
  }, 200);
}

async function beginVoiceSession(e, { wheelMode = false } = {}) {
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !active) {
    if (wheelMode) showToast("请先选择一个会话", true);
    return;
  }
  if (!active.writable) {
    if (wheelMode) showToast("当前会话不可写入", true);
    return;
  }
  if (active.agent_state === "awaiting") {
    if (wheelMode) showToast("Agent 正在等待确认，请使用上下/回车/Esc", true);
    return;
  }
  if (voiceRec || voicePress || voiceTranscribing) return;

  clearTimeout(streamTimer);
  try {
    el.msgInput.blur();
  } catch {
    // Ignore
  }

  const press = {
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    downAt: Date.now(),
    cancel: false,
    handsFree: false,
    released: false,
    wheelMode,
    wheelAction: "draft",
    instanceKey: inst.key,
    tabId: active.id,
  };
  voicePress = press;
  updateVoiceUi("recording", { wheelMode });
  el.voiceTimer.textContent = "0:00";
  if (navigator.vibrate) navigator.vibrate(15);

  const rec = await startVoiceRecording();
  if (!rec) {
    if (voicePress === press) {
      voicePress = null;
      updateVoiceUi("idle");
    }
    return;
  }
  if (voicePress !== press) {
    stopVoiceRecording(rec);
    return;
  }
  if (press.released) {
    // 若首次请求麦克风权限弹框耗时过长，避免后台静默录音
    if (!press.wheelMode && press.handsFree && !press.cancel && Date.now() - press.downAt <= VOICE_PERM_DELAY_MS) {
      voiceRec = rec;
      attachVoiceRecTimer(rec);
      updateVoiceUi("hands-free");
      return;
    }
    stopVoiceRecording(rec);
    voicePress = null;
    updateVoiceUi("idle");
    if (!press.cancel) {
      showToast("麦克风已就绪，请再次按住说话");
    }
    return;
  }
  voiceRec = rec;
  attachVoiceRecTimer(rec);
}

if (el.btnVoice) {
  el.btnVoice.addEventListener("click", () => {
    if (voiceTranscribing) return;
    // 免持录音中点击右侧切换按钮 → 结束并识别
    if (voicePress?.handsFree) {
      if (voiceRec) {
        finishVoice(false);
      } else {
        abortActiveVoice();
      }
      return;
    }
    if (voiceMode) {
      if (voicePress || voiceRec) {
        abortActiveVoice();
      } else {
        setVoiceMode(false);
      }
      return;
    }
    const inst = currentInstance();
    const active = currentTab();
    if (!inst || !active || !active.writable || active.agent_state === "awaiting") return;
    setVoiceMode(true);
  });
}

if (el.btnVoiceHold) {
  el.btnVoiceHold.addEventListener("contextmenu", (e) => {
    e.preventDefault();
  });

  el.btnVoiceHold.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();

    // 免持录音中再次点击大胶囊按钮 → 结束并识别
    if (voicePress?.handsFree) {
      if (voiceRec) {
        finishVoice(false);
      } else {
        abortActiveVoice();
      }
      return;
    }

    try {
      el.btnVoiceHold.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore pointer capture errors
    }
    beginVoiceSession(e);
  });
}

el.btnVoiceCancel?.addEventListener("click", () => {
  if (!voicePress && !voiceRec) return;
  if (voiceRec) {
    finishVoice(true);
  } else {
    abortActiveVoice();
    showToast("已取消语音输入");
  }
});

el.btnVoiceDone?.addEventListener("click", () => {
  if (!voicePress && !voiceRec) return;
  if (voiceRec) {
    finishVoice(false);
  } else {
    abortActiveVoice();
  }
});

window.addEventListener(
  "pointermove",
  (e) => {
    const press = voicePress;
    if (!press || press.handsFree || e.pointerId !== press.pointerId) return;
    if (press.wheelMode) {
      const dy = e.clientY - press.startY;
      const nextAction =
        dy < -VOICE_WHEEL_SLIDE_DISTANCE
          ? "send"
          : dy > VOICE_WHEEL_SLIDE_DISTANCE
            ? "cancel"
            : "draft";
      if (nextAction !== press.wheelAction) {
        press.wheelAction = nextAction;
        press.cancel = nextAction === "cancel";
        updateVoiceUi(nextAction === "draft" ? "recording" : nextAction, { wheelMode: true });
        if (navigator.vibrate) navigator.vibrate(12);
      }
      return;
    }
    const shouldCancel = press.startY - e.clientY > VOICE_CANCEL_DISTANCE;
    if (shouldCancel !== press.cancel) {
      press.cancel = shouldCancel;
      updateVoiceUi(shouldCancel ? "cancel" : "recording");
      if (shouldCancel && navigator.vibrate) navigator.vibrate(10);
    }
  },
  { passive: true }
);

function handleVoicePointerEnd(e, cancelled) {
  const press = voicePress;
  if (!press || press.handsFree) return;
  if (e && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;

  const captureEl = press.wheelMode ? el.skillWheelVoice : el.btnVoiceHold;
  try {
    if (e?.pointerId !== undefined && captureEl?.hasPointerCapture?.(e.pointerId)) {
      captureEl.releasePointerCapture(e.pointerId);
    }
  } catch {
    // Ignore
  }

  press.released = true;
  const heldMs = Date.now() - press.downAt;
  const movedDist = e
    ? Math.hypot((e.clientX ?? press.startX) - press.startX, (e.clientY ?? press.startY) - press.startY)
    : 0;

  if (cancelled || press.cancel || press.wheelAction === "cancel") {
    if (!voiceRec) {
      abortActiveVoice();
      showToast("已取消语音输入");
      return;
    }
    finishVoice(true);
    return;
  }

  if (press.wheelMode) {
    if (heldMs < VOICE_TAP_MS && movedDist < VOICE_TAP_MOVE_PX) {
      if (voiceRec) {
        stopVoiceRecording(voiceRec);
        voiceRec = null;
      }
      voicePress = null;
      updateVoiceUi("idle");
      showToast("按住说话：上滑发送 · 松手入草稿 · 下滑取消");
      return;
    }
    if (!voiceRec) {
      updateVoiceUi("idle");
      return;
    }
    finishVoice(false, { directSend: press.wheelAction === "send" });
    return;
  }

  // 轻点（< 280ms 且无明显滑动）→ 自动切入免持连续录音模式
  if (heldMs < VOICE_TAP_MS && movedDist < VOICE_TAP_MOVE_PX) {
    press.handsFree = true;
    updateVoiceUi("hands-free");
    return;
  }

  // 按住后松手 → 结束并识别（若麦克风尚未就绪则等待其返回后提示重试）
  if (!voiceRec) {
    updateVoiceUi("idle");
    return;
  }
  finishVoice(false);
}

window.addEventListener("pointerup", (e) => handleVoicePointerEnd(e, false));
window.addEventListener("pointercancel", (e) => handleVoicePointerEnd(e, true));

// ---------------------------------------------------------------------------
// 侧边半透明技能轮盘（主界面右滑→左侧呼出 / 左滑→右侧呼出）
// 支持：
// 1. 中心半圆「按住语音」：上滑直接发送 / 原地松手填入草稿 / 下滑取消
// 2. 外圈半透明可拨动技能环：Esc、打断(Ctrl+C)、上下控制(按住或点击后上下滑)、回车、额度查询(分 Agent 适配直发)
// 3. 往回滑向边缘或点击空白处收起
// ---------------------------------------------------------------------------
const WHEEL_ITEM_RADIUS = 116;
const WHEEL_STEP_DEG = 36;
const WHEEL_NAV_STEP_PX = 26;

const SKILL_WHEEL_DEFS = [
  { id: "esc", icon: "⎋", label: "Esc", variant: "" },
  { id: "interrupt", icon: "⚡", label: "打断", variant: "danger" },
  { id: "nav", icon: "⇅", label: "上下", variant: "" },
  { id: "enter", icon: "↵", label: "回车", variant: "primary" },
  { id: "quota", icon: "◎", label: "额度", variant: "" },
];

const wheelState = {
  open: false,
  side: "right",
  rotationDeg: 0,
  lastDetent: 0,
  navLocked: false,
  closeTimer: null,
  hudTimer: null,
  inertiaRaf: 0,
  buttons: new Map(),
};

let navKeyQueue = [];
let navKeyBusy = false;

function enqueueNavKey(keyName) {
  if (navKeyQueue.length >= 8) {
    navKeyQueue.shift();
  }
  navKeyQueue.push(keyName);
  if (!navKeyBusy) {
    drainNavKeyQueue();
  }
}

async function drainNavKeyQueue() {
  if (navKeyBusy) return;
  navKeyBusy = true;
  try {
    while (navKeyQueue.length) {
      const nextKey = navKeyQueue.shift();
      await sendKey(nextKey);
    }
  } finally {
    navKeyBusy = false;
  }
}

function getAgentQuotaSpec(tab) {
  if (!tab) return { command: "", sub: "额度", agentLabel: "", supported: false };
  const haystack = [tab.agent, tab.process, tab.title]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (haystack.includes("claude")) {
    return { command: "/usage", sub: "/usage", agentLabel: "Claude", supported: true };
  }
  if (haystack.includes("codex")) {
    return { command: "/status", sub: "/status", agentLabel: "Codex", supported: true };
  }
  if (haystack.includes("agy") || haystack.includes("antigravity")) {
    return { command: "/usage", sub: "/usage", agentLabel: "Antigravity", supported: true };
  }
  if (haystack.includes("gemini")) {
    return { command: "/stats", sub: "/stats", agentLabel: "Gemini", supported: true };
  }
  if (haystack.includes("opencode")) {
    return { command: "/status", sub: "/status", agentLabel: "OpenCode", supported: true };
  }
  if (tab.agent) {
    return { command: "/usage", sub: "/usage", agentLabel: tab.agent, supported: true };
  }
  return { command: "", sub: "额度", agentLabel: "", supported: false };
}

async function sendQuotaQuery() {
  const inst = currentInstance();
  const active = currentTab();
  if (!inst || !active) {
    showToast("请先选择一个会话", true);
    return;
  }
  if (!active.writable) {
    showToast("当前会话不可写入", true);
    return;
  }
  if (active.agent_state === "awaiting") {
    showToast("Agent 正在等待确认，请先回应或按 Esc", true);
    return;
  }
  const spec = getAgentQuotaSpec(active);
  if (!spec.supported || !spec.command) {
    showToast("当前为普通终端，无 Agent 额度查询命令", true);
    return;
  }
  const epoch = switchEpoch;
  const scopeKey = tabScopeKey(active.id, inst.key);
  const synced = syncedByKey[scopeKey] || "";
  if (navigator.vibrate) navigator.vibrate(12);
  try {
    const page = await apiRequest(`/tabs/${encodeURIComponent(active.id)}/type`, {
      method: "POST",
      instance: inst,
      body: {
        backspaces: Array.from(synced).length,
        text: spec.command,
        submit: true,
        settle_ms: 180,
        limit: 60,
      },
    });
    if (epoch !== switchEpoch) return;
    syncedByKey[scopeKey] = "";
    inputByKey[scopeKey] = "";
    delete voiceDraftByKey[scopeKey];
    el.msgInput.value = "";
    autoResizeInput();
    stickToBottom = true;
    applyScreenPage(active.id, page, inst.key);
    showToast(`已查询 ${spec.agentLabel} 额度 (${spec.command})`);
    setTimeout(() => {
      if (epoch === switchEpoch) fetchLatestScreen(active.id);
    }, 400);
    setTimeout(() => {
      if (epoch === switchEpoch) fetchLatestScreen(active.id);
    }, 1100);
  } catch (err) {
    if (epoch === switchEpoch) showToast(`查询额度失败：${err.message}`, true);
  }
}

function wrapWheelAngle(deg) {
  let a = (((deg + 90) % 180) + 180) % 180 - 90;
  if (a <= -90) a += 180;
  return a;
}

function stopWheelInertia() {
  if (wheelState.inertiaRaf) {
    cancelAnimationFrame(wheelState.inertiaRaf);
    wheelState.inertiaRaf = 0;
  }
}

function updateSkillWheelMeta() {
  const quotaBtn = wheelState.buttons.get("quota");
  if (!quotaBtn) return;
  const subEl = quotaBtn.querySelector(".skill-item-sub");
  if (!subEl) return;
  const spec = getAgentQuotaSpec(currentTab());
  subEl.textContent = spec.supported ? spec.sub : "";
  subEl.classList.toggle("hidden", !spec.supported);
}

function setWheelNavLocked(locked) {
  wheelState.navLocked = Boolean(locked);
  const navBtn = wheelState.buttons.get("nav");
  navBtn?.classList.toggle("nav-active", wheelState.navLocked);
  clearTimeout(wheelState.hudTimer);
  if (wheelState.navLocked) {
    el.skillWheelNavHud?.classList.remove("hidden", "dir-up", "dir-down");
    if (el.skillWheelNavText) el.skillWheelNavText.textContent = "上下滑动 · 点空白退出";
  } else {
    el.skillWheelNavHud?.classList.add("hidden");
    el.skillWheelNavHud?.classList.remove("dir-up", "dir-down");
  }
}

function flashNavHud(direction, count = 1) {
  if (!el.skillWheelNavHud) return;
  clearTimeout(wheelState.hudTimer);
  el.skillWheelNavHud.classList.remove("hidden", "dir-up", "dir-down");
  el.skillWheelNavHud.classList.add(direction === "Up" ? "dir-up" : "dir-down");
  if (el.skillWheelNavText) {
    el.skillWheelNavText.textContent =
      direction === "Up" ? `上移 ↑${count > 1 ? ` ×${count}` : ""}` : `下移 ↓${count > 1 ? ` ×${count}` : ""}`;
  }
  wheelState.hudTimer = setTimeout(() => {
    if (wheelState.navLocked) {
      el.skillWheelNavHud?.classList.remove("dir-up", "dir-down");
      if (el.skillWheelNavText) el.skillWheelNavText.textContent = "上下滑动 · 点空白退出";
    } else {
      el.skillWheelNavHud?.classList.add("hidden");
      el.skillWheelNavHud?.classList.remove("dir-up", "dir-down");
    }
  }, 420);
}

function layoutSkillWheelItems() {
  const dir = wheelState.side === "left" ? 1 : -1;
  SKILL_WHEEL_DEFS.forEach((def, idx) => {
    const btn = wheelState.buttons.get(def.id);
    if (!btn) return;
    const baseAngle = (idx - 2) * WHEEL_STEP_DEG;
    const angle = wrapWheelAngle(baseAngle + wheelState.rotationDeg);
    const rad = (angle * Math.PI) / 180;
    const x = dir * WHEEL_ITEM_RADIUS * Math.cos(rad);
    const y = WHEEL_ITEM_RADIUS * Math.sin(rad);
    const absA = Math.abs(angle);
    const opacity = absA > 74 ? Math.max(0.14, 1 - (absA - 74) / 16) : 1;
    const scale = absA < 18 ? 1.07 - (absA / 18) * 0.07 : absA > 74 ? 0.88 : 1;
    btn.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
    btn.style.opacity = opacity.toFixed(2);
    btn.classList.toggle("focused", absA < 18);
  });
}

function initSkillWheelDom() {
  if (!el.skillWheelItems) return;
  el.skillWheelItems.innerHTML = "";
  wheelState.buttons.clear();
  SKILL_WHEEL_DEFS.forEach((def) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `skill-wheel-item${def.variant ? ` ${def.variant}` : ""}`;
    btn.dataset.skill = def.id;
    btn.setAttribute("aria-label", def.label);

    const icon = document.createElement("span");
    icon.className = "skill-item-icon";
    icon.textContent = def.icon;

    const label = document.createElement("span");
    label.className = "skill-item-label";
    label.textContent = def.label;

    btn.append(icon, label);
    if (def.id === "quota") {
      const sub = document.createElement("span");
      sub.className = "skill-item-sub hidden";
      btn.appendChild(sub);
    }
    el.skillWheelItems.appendChild(btn);
    wheelState.buttons.set(def.id, btn);
  });
  updateSkillWheelMeta();
  layoutSkillWheelItems();
}

function snapSkillWheel(initialVelocity = 0) {
  stopWheelInertia();
  let velocity = Math.max(-18, Math.min(18, initialVelocity));
  let snapping = Math.abs(velocity) < 0.8;
  let targetDeg = Math.round(wheelState.rotationDeg / WHEEL_STEP_DEG) * WHEEL_STEP_DEG;

  const step = () => {
    if (!snapping) {
      wheelState.rotationDeg += velocity;
      velocity *= 0.88;
      const detent = Math.round(wheelState.rotationDeg / WHEEL_STEP_DEG);
      if (detent !== wheelState.lastDetent) {
        wheelState.lastDetent = detent;
        if (navigator.vibrate) navigator.vibrate(6);
      }
      if (Math.abs(velocity) < 0.65) {
        snapping = true;
        targetDeg = Math.round(wheelState.rotationDeg / WHEEL_STEP_DEG) * WHEEL_STEP_DEG;
      }
    } else {
      const diff = targetDeg - wheelState.rotationDeg;
      if (Math.abs(diff) < 0.35) {
        wheelState.rotationDeg = targetDeg;
        layoutSkillWheelItems();
        wheelState.inertiaRaf = 0;
        return;
      }
      wheelState.rotationDeg += diff * 0.24;
    }
    layoutSkillWheelItems();
    wheelState.inertiaRaf = requestAnimationFrame(step);
  };
  wheelState.inertiaRaf = requestAnimationFrame(step);
}

function getWheelCenter() {
  const rect = el.skillWheel?.getBoundingClientRect();
  if (!rect) return { cx: 0, cy: window.innerHeight * 0.54 };
  return {
    cx: rect.left + rect.width / 2,
    cy: rect.top + rect.height / 2,
  };
}

function canOpenSkillWheel() {
  if (wheelState.open) return false;
  if (voicePress || voiceRec || voiceTranscribing) return false;
  if (el.drawerTabs?.classList.contains("drawer-open")) return false;
  if (!el.modalNewTab?.classList.contains("hidden")) return false;
  if (!el.modalSettings?.classList.contains("hidden")) return false;
  if (!el.modalInstance?.classList.contains("hidden")) return false;
  if (document.documentElement.classList.contains("keyboard-open")) return false;
  return true;
}

function openSkillWheel(side, anchorY = null) {
  if (!el.skillWheelLayer || !el.skillWheel) return;
  clearTimeout(wheelState.closeTimer);
  stopWheelInertia();
  try {
    el.msgInput?.blur();
  } catch {
    // Ignore
  }

  wheelState.side = side === "left" ? "left" : "right";
  wheelState.open = true;
  setWheelNavLocked(false);

  const vh = window.visualViewport?.height || window.innerHeight;
  const minY = Math.min(vh * 0.5, 224);
  const maxY = Math.max(minY, vh - 236);
  const desiredY = typeof anchorY === "number" && Number.isFinite(anchorY) ? anchorY : vh * 0.56;
  const clampedY = Math.round(Math.max(minY, Math.min(maxY, desiredY)));

  el.skillWheel.dataset.side = wheelState.side;
  el.skillWheel.style.setProperty("--wheel-y", `${clampedY}px`);
  el.skillWheel.style.transform = "";
  el.skillWheel.classList.remove("dragging-close");

  updateSkillWheelMeta();
  layoutSkillWheelItems();

  el.skillWheelLayer.classList.remove("hidden");
  el.skillWheelLayer.setAttribute("aria-hidden", "false");
  void el.skillWheel.offsetWidth;
  el.skillWheelLayer.classList.add("open");
  if (navigator.vibrate) navigator.vibrate(12);
}

function closeSkillWheel() {
  if (!el.skillWheelLayer || !el.skillWheel) return;
  if (!wheelState.open && el.skillWheelLayer.classList.contains("hidden")) return;
  wheelState.open = false;
  stopWheelInertia();
  setWheelNavLocked(false);
  el.skillWheel.classList.remove("dragging-close");
  el.skillWheel.style.transform = "";
  el.skillWheelLayer.classList.remove("open");
  el.skillWheelLayer.setAttribute("aria-hidden", "true");
  clearTimeout(wheelState.closeTimer);
  wheelState.closeTimer = setTimeout(() => {
    if (!wheelState.open) {
      el.skillWheelLayer?.classList.add("hidden");
    }
  }, 240);
}

function executeWheelSkill(skillId) {
  if (skillId === "nav") {
    setWheelNavLocked(!wheelState.navLocked);
    if (navigator.vibrate) navigator.vibrate(10);
    return;
  }
  if (skillId === "enter") {
    setWheelNavLocked(false);
    sendKey("Enter");
    return;
  }
  if (skillId === "esc") {
    setWheelNavLocked(false);
    sendKey("Esc");
    showToast("已发送 Esc");
    return;
  }
  if (skillId === "interrupt") {
    setWheelNavLocked(false);
    sendKey("Ctrl+C");
    showToast("已发送打断 (Ctrl+C)");
    return;
  }
  if (skillId === "quota") {
    setWheelNavLocked(false);
    sendQuotaQuery();
  }
}

initSkillWheelDom();

// 1) 主界面横向滑动呼出轮盘（右滑 → 左侧出现，左滑 → 右侧出现）
let viewportSwipe = null;

el.viewport.addEventListener(
  "touchstart",
  (e) => {
    if (e.touches.length !== 1 || !canOpenSkillWheel()) {
      viewportSwipe = null;
      return;
    }
    const t = e.touches[0];
    viewportSwipe = {
      startX: t.clientX,
      startY: t.clientY,
      startScrollLeft: el.viewport.scrollLeft,
      maxScrollLeft: Math.max(0, el.viewport.scrollWidth - el.viewport.clientWidth),
      aborted: false,
      triggered: false,
    };
  },
  { passive: true }
);

el.viewport.addEventListener(
  "touchmove",
  (e) => {
    const sw = viewportSwipe;
    if (!sw || sw.aborted || sw.triggered || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - sw.startX;
    const dy = t.clientY - sw.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (absY > 22 && absY > absX) {
      sw.aborted = true;
      return;
    }
    if (absX < 48 || absX < absY * 1.45) return;

    const sel = window.getSelection?.()?.toString();
    if (sel) {
      sw.aborted = true;
      return;
    }

    // 横向滚动(nowrap)模式下，仅在已滚到边界或从屏幕边缘起滑时呼出轮盘，避免干扰横向看代码
    if (!state.wrap && sw.maxScrollLeft > 4) {
      const edgeZone = 48;
      const allowRightSwipe = sw.startScrollLeft <= 4 || sw.startX <= edgeZone;
      const allowLeftSwipe =
        sw.startScrollLeft >= sw.maxScrollLeft - 4 || sw.startX >= window.innerWidth - edgeZone;
      if ((dx > 0 && !allowRightSwipe) || (dx < 0 && !allowLeftSwipe)) {
        sw.aborted = true;
        return;
      }
    }

    sw.triggered = true;
    // A 方案（抽屉拉出感）：右滑(dx > 0) → 左侧呼出；左滑(dx < 0) → 右侧呼出
    openSkillWheel(dx > 0 ? "left" : "right", sw.startY);
  },
  { passive: true }
);

el.viewport.addEventListener(
  "touchend",
  () => {
    viewportSwipe = null;
  },
  { passive: true }
);
el.viewport.addEventListener(
  "touchcancel",
  () => {
    viewportSwipe = null;
  },
  { passive: true }
);

// 2) 轮盘中心半圆「按住语音」（上滑直接发送 / 松手填入草稿 / 下滑取消）
if (el.skillWheelVoice) {
  el.skillWheelVoice.addEventListener("contextmenu", (e) => {
    e.preventDefault();
  });

  el.skillWheelVoice.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setWheelNavLocked(false);
    try {
      el.skillWheelVoice.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore pointer capture errors
    }
    beginVoiceSession(e, { wheelMode: true });
  });
}

// 3) 轮盘外环交互：拨动旋转 / 往回滑收起 / 点按技能 / 上下滑动控制
let ringGesture = null;

function pointerAngleDeg(clientX, clientY) {
  const { cx, cy } = getWheelCenter();
  const dir = wheelState.side === "left" ? 1 : -1;
  return (Math.atan2(clientY - cy, dir * (clientX - cx)) * 180) / Math.PI;
}

if (el.skillWheelRing) {
  el.skillWheelRing.addEventListener("contextmenu", (e) => e.preventDefault());

  el.skillWheelRing.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (!wheelState.open || voicePress || voiceRec) return;
    e.preventDefault();
    stopWheelInertia();

    const itemBtn = e.target.closest?.(".skill-wheel-item") || null;
    const skillId = itemBtn?.dataset?.skill || "";
    itemBtn?.classList.add("pressed");

    ringGesture = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastAngle: pointerAngleDeg(e.clientX, e.clientY),
      velocity: 0,
      itemBtn,
      skillId,
      mode: "pending", // pending | rotate | dismiss | nav
      navAnchorY: e.clientY,
      navCount: 0,
      lastNavDir: "",
    };

    try {
      el.skillWheelRing.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
  });

  el.skillWheelRing.addEventListener("pointermove", (e) => {
    const g = ringGesture;
    if (!g || e.pointerId !== g.pointerId) return;

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const dist = Math.hypot(dx, dy);
    const towardEdge = wheelState.side === "left" ? -dx : dx;

    if (g.mode === "pending") {
      if (dist < 10) return;
      g.itemBtn?.classList.remove("pressed");

      // 优先检测“往回滑向边缘”收起手势
      if (towardEdge > 18 && absX > absY * 1.35) {
        g.mode = "dismiss";
        el.skillWheel?.classList.add("dragging-close");
      } else if (
        (g.skillId === "nav" && absY >= absX) ||
        (wheelState.navLocked && absY > absX * 1.15)
      ) {
        g.mode = "nav";
        g.navAnchorY = g.startY;
        wheelState.buttons.get("nav")?.classList.add("nav-active");
      } else {
        g.mode = "rotate";
        g.lastAngle = pointerAngleDeg(e.clientX, e.clientY);
      }
    }

    if (g.mode === "dismiss") {
      const pull = Math.max(0, Math.min(180, towardEdge));
      const tx = wheelState.side === "left" ? -pull : pull;
      if (el.skillWheel) {
        el.skillWheel.style.transform = `translate3d(${tx}px, 0, 0)`;
      }
      return;
    }

    if (g.mode === "nav") {
      while (e.clientY - g.navAnchorY <= -WHEEL_NAV_STEP_PX) {
        g.navAnchorY -= WHEEL_NAV_STEP_PX;
        g.navCount = g.lastNavDir === "Up" ? g.navCount + 1 : 1;
        g.lastNavDir = "Up";
        enqueueNavKey("Up");
        flashNavHud("Up", g.navCount);
      }
      while (e.clientY - g.navAnchorY >= WHEEL_NAV_STEP_PX) {
        g.navAnchorY += WHEEL_NAV_STEP_PX;
        g.navCount = g.lastNavDir === "Down" ? g.navCount + 1 : 1;
        g.lastNavDir = "Down";
        enqueueNavKey("Down");
        flashNavHud("Down", g.navCount);
      }
      return;
    }

    if (g.mode === "rotate") {
      const curAngle = pointerAngleDeg(e.clientX, e.clientY);
      let delta = curAngle - g.lastAngle;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      g.lastAngle = curAngle;
      g.velocity = delta;
      wheelState.rotationDeg += delta;
      const detent = Math.round(wheelState.rotationDeg / WHEEL_STEP_DEG);
      if (detent !== wheelState.lastDetent) {
        wheelState.lastDetent = detent;
        if (navigator.vibrate) navigator.vibrate(6);
      }
      layoutSkillWheelItems();
    }
  });

  const finishRingGesture = (e, cancelled) => {
    const g = ringGesture;
    if (!g || (e && e.pointerId !== undefined && e.pointerId !== g.pointerId)) return;
    ringGesture = null;
    g.itemBtn?.classList.remove("pressed");

    try {
      if (e?.pointerId !== undefined && el.skillWheelRing.hasPointerCapture?.(e.pointerId)) {
        el.skillWheelRing.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    if (g.mode === "dismiss") {
      const dx = (e?.clientX ?? g.startX) - g.startX;
      const towardEdge = wheelState.side === "left" ? -dx : dx;
      el.skillWheel?.classList.remove("dragging-close");
      if (!cancelled && towardEdge > 42) {
        closeSkillWheel();
      } else if (el.skillWheel) {
        el.skillWheel.style.transform = "";
      }
      return;
    }

    if (g.mode === "nav") {
      if (!wheelState.navLocked) {
        wheelState.buttons.get("nav")?.classList.remove("nav-active");
      }
      return;
    }

    if (g.mode === "rotate") {
      snapSkillWheel(cancelled ? 0 : g.velocity);
      return;
    }

    if (!cancelled && g.skillId) {
      executeWheelSkill(g.skillId);
    }
  };

  el.skillWheelRing.addEventListener("pointerup", (e) => finishRingGesture(e, false));
  el.skillWheelRing.addEventListener("pointercancel", (e) => finishRingGesture(e, true));
}

// 4) 遮罩层交互：点击空白关闭 / 往回滑关闭 / 上下控制锁定态下支持上下滑动方向键
let backdropGesture = null;

if (el.skillWheelBackdrop) {
  el.skillWheelBackdrop.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (!wheelState.open || voicePress || voiceRec) return;
    backdropGesture = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      mode: "pending", // pending | dismiss | nav
      navAnchorY: e.clientY,
      navCount: 0,
      lastNavDir: "",
    };
    try {
      el.skillWheelBackdrop.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
  });

  el.skillWheelBackdrop.addEventListener("pointermove", (e) => {
    const g = backdropGesture;
    if (!g || e.pointerId !== g.pointerId) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const towardEdge = wheelState.side === "left" ? -dx : dx;

    if (g.mode === "pending") {
      if (Math.hypot(dx, dy) < 12) return;
      if (towardEdge > 16 && absX > absY * 1.25) {
        g.mode = "dismiss";
        el.skillWheel?.classList.add("dragging-close");
      } else if (wheelState.navLocked && absY > absX) {
        g.mode = "nav";
        g.navAnchorY = g.startY;
      }
    }

    if (g.mode === "dismiss") {
      const pull = Math.max(0, Math.min(180, towardEdge));
      const tx = wheelState.side === "left" ? -pull : pull;
      if (el.skillWheel) {
        el.skillWheel.style.transform = `translate3d(${tx}px, 0, 0)`;
      }
      return;
    }

    if (g.mode === "nav") {
      while (e.clientY - g.navAnchorY <= -WHEEL_NAV_STEP_PX) {
        g.navAnchorY -= WHEEL_NAV_STEP_PX;
        g.navCount = g.lastNavDir === "Up" ? g.navCount + 1 : 1;
        g.lastNavDir = "Up";
        enqueueNavKey("Up");
        flashNavHud("Up", g.navCount);
      }
      while (e.clientY - g.navAnchorY >= WHEEL_NAV_STEP_PX) {
        g.navAnchorY += WHEEL_NAV_STEP_PX;
        g.navCount = g.lastNavDir === "Down" ? g.navCount + 1 : 1;
        g.lastNavDir = "Down";
        enqueueNavKey("Down");
        flashNavHud("Down", g.navCount);
      }
    }
  });

  const finishBackdropGesture = (e, cancelled) => {
    const g = backdropGesture;
    if (!g || (e && e.pointerId !== undefined && e.pointerId !== g.pointerId)) return;
    backdropGesture = null;

    try {
      if (e?.pointerId !== undefined && el.skillWheelBackdrop.hasPointerCapture?.(e.pointerId)) {
        el.skillWheelBackdrop.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    if (g.mode === "dismiss") {
      const dx = (e?.clientX ?? g.startX) - g.startX;
      const towardEdge = wheelState.side === "left" ? -dx : dx;
      el.skillWheel?.classList.remove("dragging-close");
      if (!cancelled && towardEdge > 40) {
        closeSkillWheel();
      } else if (el.skillWheel) {
        el.skillWheel.style.transform = "";
      }
      return;
    }

    if (g.mode === "nav") return;

    if (!cancelled) {
      closeSkillWheel();
    }
  };

  el.skillWheelBackdrop.addEventListener("pointerup", (e) => finishBackdropGesture(e, false));
  el.skillWheelBackdrop.addEventListener("pointercancel", (e) => finishBackdropGesture(e, true));
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (voicePress?.handsFree) {
      if (voiceRec) {
        finishVoice(true);
      } else {
        abortActiveVoice();
        showToast("已取消语音输入");
      }
    } else if (wheelState.open && !voicePress && !voiceRec) {
      closeSkillWheel();
    } else if (voiceMode && !voicePress && !voiceRec) {
      setVoiceMode(false);
    }
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden && (voicePress || voiceRec)) {
    if (voiceRec) {
      finishVoice(true);
    } else {
      voicePress = null;
      updateVoiceUi("idle");
    }
    return;
  }
  if (!document.hidden && activeToken()) {
    if (!ws || ws.readyState !== WebSocket.OPEN) connectWebSocket();
    fetchTabs();
  }
});

let lastIsDesktop = window.innerWidth >= 768;
window.addEventListener("resize", () => {
  const isDesktop = window.innerWidth >= 768;
  if (isDesktop !== lastIsDesktop) {
    lastIsDesktop = isDesktop;
    if (isDesktop) {
      el.drawerTabs.classList.remove("drawer-open");
    }
    renderTabs();
    renderScreen();
  }
});

if (window.visualViewport) {
  let layoutMaxHeight = Math.max(window.innerHeight, window.visualViewport.height);
  const updateViewport = () => {
    const vv = window.visualViewport;
    if (!vv) return;
    if (vv.height > layoutMaxHeight) {
      layoutMaxHeight = vv.height;
    }
    const kbOpen = layoutMaxHeight - vv.height > 110;
    document.documentElement.classList.toggle("keyboard-open", kbOpen);
    if (kbOpen && wheelState.open) {
      closeSkillWheel();
    }
    document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
    document.documentElement.style.setProperty(
      "--vv-top",
      `${Math.max(0, Math.round(vv.offsetTop))}px`
    );
    if (window.scrollY !== 0 || window.scrollX !== 0) {
      window.scrollTo(0, 0);
    }
    if (stickToBottom) scrollToBottom();
  };
  window.visualViewport.addEventListener("resize", updateViewport);
  window.visualViewport.addEventListener("scroll", updateViewport);
  el.msgInput.addEventListener("focus", () => {
    setTimeout(updateViewport, 60);
    setTimeout(updateViewport, 250);
  });
  el.msgInput.addEventListener("blur", () => {
    setTimeout(updateViewport, 60);
    setTimeout(updateViewport, 250);
  });
  updateViewport();
}

if ("serviceWorker" in navigator) {
  const swPath = location.pathname.startsWith("/otty") ? "/otty/sw.js" : "/sw.js";
  navigator.serviceWorker
    .register(swPath, { scope: "/" })
    .then((reg) => reg.update())
    .catch(() => {});
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "otty_select_tab" && event.data.tab_id) {
      selectTab(event.data.tab_id);
    }
  });
  if ("caches" in window) {
    caches.keys().then((keys) => keys.forEach((k) => caches.delete(k)));
  }
}

// Init
const hashToast = importHashCredentials();
const urlParams = new URLSearchParams(location.search);
const urlInstance = (urlParams.get("instance") || "").trim();
if (urlInstance) {
  const matched = state.instances.find(
    (inst) => inst.instanceId === urlInstance || inst.key === urlInstance
  );
  if (matched) {
    state.activeInstanceKey = matched.key;
  }
}
const urlTab = (urlParams.get("tab") || "").trim();
if (urlTab && currentInstance()) {
  currentInstance().activeTabId = urlTab;
}
applyDisplayPrefs();
renderTabs();
renderScreen();
startBackgroundLoop();
if (activeToken()) {
  connectWebSocket();
  fetchTabs();
}
if (hashToast) {
  showToast(hashToast);
}
