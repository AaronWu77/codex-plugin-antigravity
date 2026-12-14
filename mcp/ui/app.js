import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";

const rootEl = document.getElementById("app");
const INITIAL_VISIBLE_COUNT = 5;

let state = {
  snapshot: null,
  etag: null,
  loading: true,
  refreshing: false,
  showAllRequests: false,
  expandedJobId: null,
  jobDetails: {},
  toast: ""
};
let livePollTimer = null;
let toastTimer = null;
let pollInFlight = false;
let refreshSeq = 0;
let activeVisibleRefreshSeq = 0;
let initialToolInputSeen = false;
let fallbackInitTimer = null;

// StandardSchemaV1 passthrough for Antigravity host extension requests
const toggleAuxPaneResultSchema = {
  "~standard": {
    version: 1,
    vendor: "codex-monitor",
    validate(value) {
      return { value: value && typeof value === "object" ? value : {} };
    }
  }
};

function isJobActiveStatus(status) {
  return status === "running" || status === "starting";
}

function hasRunningLocalPluginJob(snap = state.snapshot) {
  return Boolean(
    snap?.recentRequests?.some((r) => r.source === "plugin" && isJobActiveStatus(r.status))
  );
}

function needsRemoteReconnectPoll(snap = state.snapshot) {
  return Boolean(snap?.settings?.mergeRemote && snap?.settings?.remoteHost && !snap.remoteConnected);
}

function normalizeJobDetail(raw, fallbackPreview = "", fallbackRunning = false) {
  if (typeof raw === "string") {
    return {
      output: raw,
      isRunning: Boolean(fallbackRunning),
      activity: "",
      truncated: false,
      fileUris: [],
      meta: null
    };
  }
  if (raw && typeof raw === "object") {
    const fileUris = Array.isArray(raw.fileUris)
      ? raw.fileUris.filter(
          (f) => f && typeof f.uri === "string" && f.uri.startsWith("file://") && typeof f.label === "string"
        )
      : [];
    return {
      output: typeof raw.output === "string" ? raw.output : fallbackPreview,
      isRunning: typeof raw.isRunning === "boolean" ? raw.isRunning : Boolean(fallbackRunning),
      activity: typeof raw.activity === "string" ? raw.activity : "",
      truncated: Boolean(raw.truncated),
      fileUris,
      meta: raw.meta && typeof raw.meta === "object" ? raw.meta : null
    };
  }
  return {
    output: fallbackPreview,
    isRunning: Boolean(fallbackRunning),
    activity: "",
    truncated: false,
    fileUris: [],
    meta: null
  };
}

function sameFileUris(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].uri !== b[i].uri || a[i].label !== b[i].label) return false;
  }
  return true;
}

function storeJobDetail(id, sc) {
  if (!sc) return false;
  const next = normalizeJobDetail(sc);
  const prevRaw = state.jobDetails[id];
  if (prevRaw && typeof prevRaw === "object") {
    const prev = normalizeJobDetail(prevRaw);
    if (
      prev.output === next.output &&
      prev.isRunning === next.isRunning &&
      prev.activity === next.activity &&
      prev.truncated === next.truncated &&
      sameFileUris(prev.fileUris, next.fileUris) &&
      prev.meta?.status === next.meta?.status
    ) {
      return false;
    }
  }
  state.jobDetails[id] = next;
  return true;
}

function scheduleToastClear(msg, durationMs = 2400) {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (!msg || durationMs <= 0) return;
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (state.toast === msg) {
      state.toast = "";
      const statusEl = document.getElementById("topbar-status");
      if (statusEl) {
        statusEl.textContent = fmtTimeAgo(state.snapshot?.fetchedAt);
      } else {
        render();
      }
    }
  }, durationMs);
}

function showToast(msg, durationMs = 2400) {
  state.toast = msg;
  const statusEl = document.getElementById("topbar-status");
  if (statusEl) {
    statusEl.textContent = msg || fmtTimeAgo(state.snapshot?.fetchedAt);
  } else {
    render();
  }
  scheduleToastClear(msg, durationMs);
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v === 0) return "0";
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(2).replace(/\.?0+$/, "")}K`;
  return String(v);
}

function fmtBytes(bytes) {
  const b = Number(bytes || 0);
  if (!b) return "";
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MiB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KiB`;
  return `${b} B`;
}

function fmtDateShort(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${m}-${day}`;
}

function fmtReqTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${hh}:${mm}:${ss}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}-${da} ${hh}:${mm}`;
}

function fmtResetCountdown(iso) {
  if (!iso) return "";
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return "";
  const diffMs = target - Date.now();
  if (diffMs <= 0) return "即将重置";
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${mins}分后重置`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return `${hrs}h${remMins > 0 ? `${remMins}m` : ""}后重置`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return `${days}d${remHrs > 0 ? ` ${remHrs}h` : ""}后重置`;
}

function fmtTimeAgo(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec}s 前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
  return fmtDateShort(iso);
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function transportBadge({ transportPolicy, fallbackObserved, fallbackReason }) {
  if (fallbackObserved) {
    return `<span class="pill-mode" title="${esc(fallbackReason || "WebSocket 已回退至 Stream")}">WS→Stream 回退</span>`;
  }
  if (transportPolicy === "ws-enabled") return `<span class="pill-mode" title="已启用 WebSocket">WS</span>`;
  if (transportPolicy === "stream-only") return `<span class="pill-mode">Stream</span>`;
  if (transportPolicy === "cli-default") return `<span class="pill-mode">CLI 默认</span>`;
  return "";
}

function buildTopLeftCard(snap, route) {
  if (route.auth === "api_key") return { label: "API 线路", value: route.label, sub: route.baseUrl };
  const { account, rateLimits } = snap;
  const creditsBal = Number(rateLimits?.credits?.balance || 0);
  const voucherExpiry = fmtDateShort(rateLimits?.nextResetVoucherExpiresAt);
  const voucherText =
    rateLimits?.resetVouchers > 0
      ? `重置券 ${rateLimits.resetVouchers}${voucherExpiry ? ` (${voucherExpiry}到期)` : ""}`
      : "";

  // Case 1: Explicit monetary/API credits balance
  if (rateLimits?.credits?.hasCredits && (creditsBal > 0 || rateLimits.credits.unlimited)) {
    return {
      label: "账户余额",
      value: rateLimits.credits.unlimited ? "Unlimited" : `$${creditsBal.toFixed(2)}`,
      sub: [account.planDisplay, voucherText].filter(Boolean).join(" · ")
    };
  }

  // Case 2: Account has BOTH a short window (e.g. 5h) AND a long window (e.g. 7d)
  if (rateLimits?.hasShortWindow && rateLimits.shortWindow && rateLimits.longWindow) {
    const sw = rateLimits.shortWindow;
    return {
      label: `${sw.label} 窗口余量`,
      value: `${sw.remainingPercent}%`,
      sub: [
        account.planDisplay,
        fmtResetCountdown(sw.resetsAt) || `已用 ${sw.usedPercent}%`,
        voucherText
      ]
        .filter(Boolean)
        .join(" · ")
    };
  }

  // Case 3: Account has NO 5h window (e.g. Pro with single 7d window)
  const subParts = [];
  if (voucherText) {
    subParts.push(voucherText);
  }
  if (account?.subscriptionUntil) {
    subParts.push(`订阅至 ${fmtDateShort(account.subscriptionUntil)}`);
  } else if (!voucherText) {
    subParts.push(account?.ordinaryUsageAllowed !== false ? "状态正常" : "受限");
  }
  return {
    label: "账户套餐",
    value: account?.planDisplay || "Pro",
    sub: subParts.join(" · ")
  };
}

function renderFatalFallback(message) {
  if (!rootEl) return;
  const text = String(message || "界面渲染失败").slice(0, 200);
  rootEl.innerHTML = `<div class="shell"><div class="empty-hint">${esc(text)} <button type="button" class="icon-btn" id="btn-retry-init">↻ 重试</button></div></div>`;
  const retryBtn = document.getElementById("btn-retry-init");
  if (retryBtn) retryBtn.onclick = () => refreshData(true);
}

window.addEventListener("error", (event) => {
  if (!state.snapshot) {
    renderFatalFallback(event?.error?.message || event?.message || "加载异常");
  }
});

window.addEventListener("unhandledrejection", (event) => {
  if (!state.snapshot) {
    renderFatalFallback(event?.reason?.message || String(event?.reason || "异步加载异常"));
  }
});

function render() {
  try {
    renderUnsafe();
  } catch (err) {
    renderFatalFallback(err?.message || "面板渲染失败");
  }
}

function renderUnsafe() {
  if (!state.snapshot) {
    const failed = !state.loading && !state.refreshing && Boolean(state.toast);
    rootEl.innerHTML = failed
      ? `<div class="shell"><div class="empty-hint">${esc(state.toast)} <button type="button" class="icon-btn" id="btn-retry-init">↻ 重试</button></div></div>`
      : `<div class="shell"><div class="empty-hint">正在加载 Codex 状态…</div></div>`;
    const retryBtn = document.getElementById("btn-retry-init");
    if (retryBtn) retryBtn.onclick = () => refreshData(true);
    return;
  }

  const snap = state.snapshot;
  const route = snap.providers?.find(p => p.id === snap.viewedProvider) || snap.providers?.[0];
  if (!route) {
    renderFatalFallback("未找到可用线路配置");
    return;
  }
  const oauth = route.auth === "chatgpt_oauth";
  const leftCard = buildTopLeftCard(snap, route);
  const ts = snap.tokenStats || {};
  const settings = snap.settings || {};
  const streamOnly = settings.transportMode === "stream-only";
  const windows = snap.rateLimits?.windows || [];
  const accountLabel = snap.account?.label || "Codex";

  let capsulesHtml =
    windows.length > 0
      ? windows
          .map((w, idx) => {
            const rem = w.remainingPercent;
            const toneClass = rem <= 15 ? "danger" : rem <= 35 ? "warn" : "";
            const leftTitle =
              idx === windows.length - 1 ? esc(accountLabel) : `${esc(accountLabel)} · 短期窗口`;
            const resetTxt = fmtResetCountdown(w.resetsAt);
            return `
              <div class="quota-capsule" title="剩余 ${rem}%（已用 ${w.usedPercent}%）${resetTxt ? ` · ${resetTxt}` : ""}">
                <div class="quota-fill ${toneClass}" style="width: ${rem}%"></div>
                <div class="quota-left">
                  <div class="quota-account">${leftTitle}</div>
                  <div class="quota-meta">已用 ${w.usedPercent}%${resetTxt ? ` · ${esc(resetTxt)}` : ""}</div>
                </div>
                <div class="quota-right">
                  <span class="quota-win">${esc(w.label)}</span>
                  <span class="quota-pct">${rem}%</span>
                </div>
              </div>
            `;
          })
          .join("")
      : `
        <div class="quota-capsule">
          <div class="quota-left">
            <div class="quota-account">${esc(accountLabel)}</div>
            <div class="quota-meta">${esc(snap.account?.email || "本地已登录")}</div>
          </div>
          <div class="quota-right">
            <span class="quota-win">${esc(snap.account?.planDisplay || "")}</span>
            <span class="quota-pct">—</span>
          </div>
        </div>
      `;

  function capsule(label, value) {
    return `<div class="quota-capsule"><span class="quota-account">${esc(label)}</span><b>${esc(value)}</b></div>`;
  }
  if (!oauth) {
    capsulesHtml = capsule("线路累计用量", fmtTokens(ts.totalTokens) + " tokens");
    if (snap.billing) capsulesHtml += capsule("OpenAI 组织本月支出（UTC）",
      snap.billing.error ?? ("USD " + Number(snap.billing.spend).toFixed(2)));
  } else if (snap.rateLimits.resetVouchers) {
    const expiry = fmtDateShort(snap.rateLimits.nextResetVoucherExpiresAt);
    capsulesHtml += capsule("重置券", snap.rateLimits.resetVouchers + " 张" + (expiry ? " · " + expiry + " 到期" : ""));
  }

  const prevDetailEl = rootEl.querySelector(".req-detail-log");
  const prevScrollState = prevDetailEl
    ? {
        jobId: prevDetailEl.getAttribute("data-detail-log-id"),
        wasLive: prevDetailEl.getAttribute("data-detail-running") === "true",
        scrollTop: prevDetailEl.scrollTop,
        wasNearBottom:
          prevDetailEl.scrollHeight - prevDetailEl.scrollTop - prevDetailEl.clientHeight <= 24
      }
    : null;

  const allReqs = snap.recentRequests || [];
  const visibleReqs = state.showAllRequests ? allReqs : allReqs.slice(0, INITIAL_VISIBLE_COUNT);
  const hiddenCount = Math.max(0, allReqs.length - INITIAL_VISIBLE_COUNT);

  const reqsHtml =
    visibleReqs.length > 0
      ? visibleReqs
          .map((r) => {
            const isExpanded = state.expandedJobId === r.id;
            const reqIsActive = isJobActiveStatus(r.status);
            const detail = normalizeJobDetail(state.jobDetails[r.id], r.preview ?? "", reqIsActive);
            const isDetailRunning = Boolean(reqIsActive);
            const isRemote = r.hostBadge === "远端";
            const sizeText = fmtBytes(r.sizeBytes);
            let detailHtml = "";
            if (isExpanded) {
              const metaLines = [
                r.summary ? `任务摘要: ${r.summary}` : "",
                r.sessionId ? `Session ID: ${r.sessionId}` : "",
                r.cwd ? `工作目录: ${r.cwd}` : ""
              ].filter(Boolean);
              const outputText = detail.output || "";
              const tailSection = outputText || (isDetailRunning ? "正在等待日志输出…" : "");
              const detailBody = [metaLines.join("\n"), tailSection].filter(Boolean).join("\n\n");
              const liveBarHtml = isDetailRunning
                ? `<div class="detail-live-bar">
                    <span class="detail-live-badge">
                      <span class="live-dot" aria-hidden="true"></span>
                      <span>实时尾日志</span>
                    </span>
                    ${
                      detail.activity
                        ? `<span class="detail-activity" title="${esc(detail.activity)}">${esc(detail.activity)}</span>`
                        : ""
                    }
                  </div>`
                : "";
              const filesHtml =
                detail.fileUris.length > 0
                  ? `<div class="detail-files">
                      <span class="detail-files-label">已修改文件</span>
                      <div class="file-chip-list">
                        ${detail.fileUris
                          .map(
                            (f) =>
                              `<button type="button" class="file-chip" data-file-uri="${esc(f.uri)}" aria-label="打开文件 ${esc(f.label)}" title="在侧边栏打开 ${esc(f.label)}"><span class="file-chip-icon" aria-hidden="true">↗</span><span class="file-chip-name">${esc(f.label)}</span></button>`
                          )
                          .join("")}
                      </div>
                    </div>`
                  : "";
              const truncatedHtml = detail.truncated
                ? `<div class="detail-truncated-hint">${
                    isDetailRunning ? "已截断，仅显示最新尾部日志" : "输出较长，仅显示截断内容"
                  }</div>`
                : "";
              detailHtml = `<div class="req-detail" data-detail-job-id="${esc(r.id)}">
                ${liveBarHtml}
                ${filesHtml}
                ${truncatedHtml}
                <pre class="req-detail-log" data-detail-log-id="${esc(r.id)}" data-detail-running="${
                  isDetailRunning ? "true" : "false"
                }">${esc(detailBody)}</pre>
              </div>`;
            }
            return `
              <div class="req-card" data-job-id="${esc(r.id)}" data-job-source="${esc(r.source)}">
                <div class="req-grid">
                  <div class="req-left-col">
                    <div class="req-line1">
                      <span class="pill-host ${isRemote ? "remote" : ""}">${esc(r.hostBadge || "本地")}</span>
                      <span class="pill-mode">${esc(r.modeBadge || "全量")}</span>
                      ${transportBadge(r)}
                      ${
                        reqIsActive
                          ? `<span class="pill-live"><span class="live-dot" aria-hidden="true"></span>运行中</span>`
                          : ""
                      }
                      <span class="req-model-name">${esc(r.model || "—")}</span>
                      <span class="req-category">${esc(r.categoryText || "对话")}</span>
                    </div>
                    <div class="req-line2">
                      <span class="provider-pill">${esc(r.providerLabel)}</span> ${esc(r.summary || r.categoryText)}
                    </div>
                    <div class="req-line3">
                      <span>思考 <b>${esc(r.effort || "high")}</b></span>
                      ${sizeText ? `<span>请求体 <b>${esc(sizeText)}</b></span>` : ""}
                      ${r.elapsed ? `<span>耗时 <b>${esc(r.elapsed)}</b></span>` : ""}
                    </div>
                  </div>
                  <div class="req-right-col">
                    <div class="tok-row">
                      <span class="tok-time">${esc(fmtReqTimestamp(r.timestamp))}</span>
                      <span class="tok-cell">Input <b>${fmtTokens(r.inputTokens)}</b></span>
                      <span class="tok-cell">Output <b>${fmtTokens(r.outputTokens)}</b></span>
                    </div>
                    <div class="tok-row">
                      <span class="tok-cell">Cache W <b>${fmtTokens(r.cacheWriteTokens)}</b></span>
                      <span class="tok-cell">Cache R <b>${fmtTokens(r.cacheReadTokens)}</b></span>
                    </div>
                  </div>
                </div>
                ${detailHtml}
              </div>
            `;
          })
          .join("")
      : `<div class="empty-hint">暂无近期 Codex 请求记录</div>`;

  rootEl.innerHTML = `
    <div class="shell">
      <div class="topbar">
        <div class="brand">
          <span class="brand-dot"></span>
          <span>Codex Monitor</span>
        </div>
        <div class="topbar-right">
          <span id="topbar-status" role="status" aria-live="polite">${esc(state.toast || fmtTimeAgo(snap.fetchedAt))}</span>
          <button class="icon-btn" id="btn-refresh" ${state.refreshing ? "disabled" : ""}>
            ${state.refreshing ? "刷新中…" : "↻ 刷新"}
          </button>
        </div>
      </div>

      <div class="provider-bar panel">
        <label>查看线路 <select id="view-provider" ${state.refreshing ? "disabled" : ""}>
          ${snap.providers.map(p => `<option value="${esc(p.id)}" ${route.id === p.id ? "selected" : ""}>${esc(p.label)}${p.id === snap.defaultProvider ? " · 默认" : ""}</option>`).join("")}
        </select></label>
        <button class="icon-btn" id="default-provider" ${route.id === snap.defaultProvider ? "disabled" : ""}>设为默认</button>
        <button class="icon-btn" id="manage-provider">${oauth ? "测试连通性" : "管理线路"}</button>
        <button class="icon-btn" id="new-provider">+ 新增线路</button>
      </div>

      <div class="metrics-grid">
        <div class="metric-card">
          <div class="metric-label"><span>${esc(leftCard.label)}</span></div>
          <div class="metric-value">${esc(leftCard.value)}</div>
          <div class="metric-sub" title="${esc(leftCard.sub)}">${esc(leftCard.sub)}</div>
        </div>
        <div class="metric-card">
          <div class="metric-label"><span>今日用量</span></div>
          <div class="metric-value">${fmtTokens(ts.todayTokens)}</div>
          <div class="metric-sub">累计消耗 ${fmtTokens(ts.totalTokens)} · 近7日 ${fmtTokens(ts.weekTokens)}</div>
        </div>
      </div>

      <div class="quota-list">
        ${capsulesHtml}
      </div>

      <div class="panel">
        <div class="panel-title">
          <span>协同路由与反防御策略</span>
          <div class="toggle-group" style="flex-wrap: wrap">
            <button class="toggle-btn ${streamOnly ? "" : "on"}" id="btn-transport" title="切换传输模式为${streamOnly ? "WS 优先" : "仅 Stream"}">
              ${streamOnly ? "仅 Stream" : "WS 优先"}
            </button>
            <button class="toggle-btn ${settings.mergeRemote ? "remote-on" : ""}" id="btn-remote" ${settings.remoteHost ? "" : "disabled"} title="${esc(settings.remoteHost || "使用 config --remote-host 配置 SSH 主机")}">
              远端合并 ${settings.mergeRemote ? (snap.remoteConnected ? "ON · 已连接" : "ON · 离线轮询中") : "OFF"}
            </button>
            <button class="toggle-btn ${settings.antiDefensive ? "on" : ""}" id="btn-antidef">
              反防御 ${settings.antiDefensive ? "ON" : "OFF"}
            </button>
          </div>
        </div>
        <div class="config-rows">
          ${(() => {
            const opts = oauth
              ? [{ val: "gpt-6.3-astra", label: "6.3-Astra" }, { val: "gpt-6.2-sol", label: "6.2-Sol" }]
              : (route.models || []).map(m => ({ val: m.alias || m.id, label: m.alias || m.id, title: m.id }));
            const saved = oauth ? null : settings.providerModels?.[route.id];
            const pickActive = (pref) => {
              if (oauth) return pref;
              const hit = opts.find(o => o.val === pref || o.title === pref);
              return hit ? hit.val : (opts[0]?.val || "");
            };
            const activeTask = pickActive(saved?.taskModel || settings.taskModel);
            const activeReview = pickActive(saved?.reviewModel || settings.reviewModel);
            const renderBtns = (active) => opts.length
              ? opts.map(o => `<button class="seg-btn ${active === o.val ? "active" : ""}" data-val="${esc(o.val)}"${o.title ? ` title="${esc(o.title)}"` : ""}>${esc(o.label)}</button>`).join("")
              : `<span class="config-empty">请先在「管理线路」中添加模型</span>`;
            return `
          <div class="config-row">
            <span class="config-label">Task 主力模型</span>
            <div class="seg-group" data-setting="taskModel">${renderBtns(activeTask)}</div>
          </div>
          <div class="config-row">
            <span class="config-label">Review 审查模型</span>
            <div class="seg-group" data-setting="reviewModel">${renderBtns(activeReview)}</div>
          </div>`;
          })()}
          <div class="config-row">
            <span class="config-label">默认思考强度</span>
            <div class="seg-group" data-setting="defaultEffort">
              ${["low", "medium", "high", "xhigh", "max"]
                .map(
                  (ef) =>
                    `<button class="seg-btn ${settings.defaultEffort === ef ? "active" : ""}" data-val="${ef}">${ef}</button>`
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>

      <div class="req-section">
        <div class="req-header">
          <span class="req-header-title">最近请求</span>
          <div class="req-header-meta">
            <span>${state.showAllRequests ? `全部 ${allReqs.length} 条` : `最近 ${Math.min(INITIAL_VISIBLE_COUNT, allReqs.length)} 条`}</span>
            ${
              hiddenCount > 0
                ? `<button class="link-btn" id="btn-toggle-more-top">${state.showAllRequests ? "收起" : `展开全部 (${allReqs.length})`}</button>`
                : ""
            }
          </div>
        </div>
        <div class="req-list">
          ${reqsHtml}
        </div>
        ${
          hiddenCount > 0
            ? `<button class="expand-bar" id="btn-toggle-more-bottom">${
                state.showAllRequests ? "收起较早请求 ▴" : `展开更多请求（其余 ${hiddenCount} 条）▾`
              }</button>`
            : ""
        }
        <div class="req-footnote">
          汇总所选线路的本地${settings.mergeRemote ? "与远端 SSH " : ""}模型请求（含插件委派与 CLI 子代理调用）；自动过滤后台高频 Guardian 自动巡检刷屏项。
        </div>
      </div>
    </div>
  `;

  bindEvents();

  const nextDetailEl = rootEl.querySelector(".req-detail-log");
  if (nextDetailEl) {
    const nextJobId = nextDetailEl.getAttribute("data-detail-log-id");
    const isLive = nextDetailEl.getAttribute("data-detail-running") === "true";
    const sameJob = prevScrollState && prevScrollState.jobId === nextJobId;
    if (isLive) {
      if (!sameJob || prevScrollState.wasNearBottom) {
        nextDetailEl.scrollTop = nextDetailEl.scrollHeight;
      } else {
        nextDetailEl.scrollTop = prevScrollState.scrollTop;
      }
    } else if (sameJob && !prevScrollState.wasLive) {
      nextDetailEl.scrollTop = prevScrollState.scrollTop;
    }
  }

  scheduleLivePoll();
}

function clearLivePoll() {
  if (livePollTimer) {
    clearTimeout(livePollTimer);
    livePollTimer = null;
  }
}

function scheduleLivePoll() {
  clearLivePoll();
  if (document.hidden) return;
  const snap = state.snapshot;
  if (!snap) return;

  if (hasRunningLocalPluginJob(snap)) {
    livePollTimer = setTimeout(() => {
      livePollTimer = null;
      void runLivePollTick("running");
    }, 2500);
  } else if (needsRemoteReconnectPoll(snap)) {
    livePollTimer = setTimeout(() => {
      livePollTimer = null;
      void runLivePollTick("remote");
    }, 10_000);
  } else {
    // Lightweight idle ETag check every 5s while visible so newly started
    // /codex-swarm or /codex-rescue jobs appear automatically without manual refresh.
    livePollTimer = setTimeout(() => {
      livePollTimer = null;
      void runLivePollTick("idle");
    }, 5000);
  }
}

const app = new App({ name: "Codex Monitor", version: "0.2.1" }, {});

async function fetchJobDetail(id, { silent = false } = {}) {
  if (!id) return false;
  try {
    const res = await app.callServerTool({
      name: "codex_app_job_detail",
      arguments: { jobId: id }
    });
    if (res?.structuredContent) {
      const updated = storeJobDetail(id, res.structuredContent);
      if (updated && state.expandedJobId === id) {
        render();
      }
      return updated;
    }
  } catch {
    if (!silent) showToast("获取任务详情失败");
  }
  return false;
}

async function openFileInAuxPane(uri) {
  if (!uri || typeof uri !== "string" || !uri.startsWith("file://")) {
    showToast("无效的文件链接");
    return;
  }
  try {
    const result = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri }
      },
      toggleAuxPaneResultSchema
    );
    if (result?.isError) {
      showToast("当前视图不支持侧边栏打开文件");
    }
  } catch (err) {
    const code = err?.code;
    const msg = String(err?.message || "");
    if (code === -32601 || msg.includes("-32601") || /method not found/i.test(msg)) {
      showToast("当前视图不支持侧边栏打开文件");
    } else {
      showToast("无法在侧边栏打开文件");
    }
  }
}

async function runLivePollTick(mode) {
  if (document.hidden || state.refreshing || pollInFlight) {
    if (!document.hidden) scheduleLivePoll();
    return;
  }
  pollInFlight = true;
  try {
    const expandedId = state.expandedJobId;
    const expandedReqBefore = expandedId
      ? state.snapshot?.recentRequests?.find((r) => r.id === expandedId)
      : null;
    const expandedWasRunningPlugin = Boolean(
      expandedReqBefore &&
        expandedReqBefore.source === "plugin" &&
        (isJobActiveStatus(expandedReqBefore.status) ||
          normalizeJobDetail(state.jobDetails[expandedId]).isRunning)
    );

    if (mode === "running" || mode === "idle") {
      await refreshData(false, state.snapshot?.viewedProvider, true);
    } else {
      await refreshData(true, state.snapshot?.viewedProvider, true);
    }

    if (!document.hidden && state.expandedJobId) {
      const curExpandedId = state.expandedJobId;
      const curReq = state.snapshot?.recentRequests?.find((r) => r.id === curExpandedId);
      const isRunningNow = Boolean(
        curReq && curReq.source === "plugin" && isJobActiveStatus(curReq.status)
      );
      const justFinished =
        expandedWasRunningPlugin && curExpandedId === expandedId && curReq?.source === "plugin";
      if (isRunningNow || justFinished) {
        await fetchJobDetail(curExpandedId, { silent: true });
      }
    }
  } finally {
    pollInFlight = false;
    scheduleLivePoll();
  }
}

async function refreshData(force = true, provider = state.snapshot?.viewedProvider, silent = false) {
  const seq = ++refreshSeq;
  const targetProvider = provider ?? state.snapshot?.viewedProvider;
  const sameProvider = !targetProvider || targetProvider === state.snapshot?.viewedProvider;
  const etag = !force && sameProvider && state.etag ? state.etag : undefined;

  if (!silent) {
    activeVisibleRefreshSeq = seq;
    state.refreshing = true;
    render();
  }

  let changed = false;
  let errorToast = "";
  try {
    const args = { forceRefresh: Boolean(force) };
    if (targetProvider) args.provider = targetProvider;
    if (etag) args.etag = etag;
    const res = await app.callServerTool({
      name: "codex_app_refresh",
      arguments: args
    });
    if (seq !== refreshSeq) return;
    if (res?.isError) {
      const msg = res?.content?.[0]?.text || "刷新失败";
      if (!silent || !state.snapshot) errorToast = msg;
    } else {
      const sc = res?.structuredContent;
      if (sc?.unchanged) {
        if (typeof sc.etag === "string") state.etag = sc.etag;
        changed = false;
      } else if (sc) {
        state.loading = false;
        state.snapshot = sc;
        if (typeof sc.etag === "string") state.etag = sc.etag;
        changed = true;
      } else if (!state.snapshot) {
        errorToast = "未获取到监控数据";
      }
    }
  } catch (err) {
    if (seq !== refreshSeq) return;
    if (!silent || !state.snapshot) errorToast = err?.message ? `刷新失败：${err.message}` : "刷新失败";
  } finally {
    const wasVisibleOwner = activeVisibleRefreshSeq === seq;
    if (wasVisibleOwner) {
      activeVisibleRefreshSeq = 0;
      state.refreshing = false;
    }
    if (seq === refreshSeq) {
      state.loading = false;
      if (errorToast) {
        state.toast = errorToast;
        render();
        if (state.snapshot) scheduleToastClear(errorToast, 2400);
      } else if (changed || wasVisibleOwner || !state.snapshot) {
        render();
      } else {
        scheduleLivePoll();
      }
    } else if (wasVisibleOwner && state.snapshot) {
      render();
    }
  }
}

async function updateSetting(patch) {
  try {
    const res = await app.callServerTool({
      name: "codex_app_save_settings",
      arguments: { ...patch, provider: state.snapshot.viewedProvider }
    });
    const sc = res?.structuredContent;
    if (sc && !sc.unchanged) {
      refreshSeq++;
      activeVisibleRefreshSeq = 0;
      state.refreshing = false;
      state.snapshot = sc;
      if (typeof sc.etag === "string") state.etag = sc.etag;
      state.toast = "已保存";
      render();
      scheduleToastClear("已保存", 1500);
    }
  } catch {
    showToast("保存失败");
  }
}

async function providerTool(action, args) {
  const result = await app.callServerTool({ name: "codex_app_" + action, arguments: args });
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent;
}

function connectionText(res) {
  return res.ok ? "连接成功 · " + res.latencyMs + " ms" : res.error;
}

function openProviderEditor(saved) {
  const defaults = state.snapshot.providers.find(p => p.id === "chatgpt").models;
  const dialog = document.createElement("dialog");
  dialog.className = "provider-editor";
  dialog.innerHTML = `
    <form>
      <header><h2>${saved ? "管理线路" : "新增线路"}</h2><button type="button" class="link-btn" data-action="close">关闭</button></header>
      <div class="provider-fields">
        <label>显示名称<input name="label" required></label>
        <label>线路 ID<input name="id" pattern="[a-z][a-z0-9_\\-]*" required></label>
        <label class="wide">线路别名（逗号分隔）<input name="aliases"></label>
        <label class="wide">Base URL<input type="url" name="baseUrl" placeholder="https://api.openai.com/v1" required></label>
        <label class="wide">API Key<input type="password" name="apiKey" autocomplete="new-password"><small data-key-status></small></label>
        <label class="wide" data-admin>Admin Key（可选）<input name="adminKey" type="password" autocomplete="new-password"><small data-admin-status></small></label>
        <label>API 协议<select name="wireApi"><option value="responses">OpenAI Responses</option><option value="chat">OpenAI Chat Completions</option></select></label>
        <label>重试策略<select name="retryPolicy"><option value="default">默认</option><option value="none">不重试</option><option value="aggressive">积极重试</option></select></label>
      </div>
      <section><h3>模型目录</h3><div class="editor-actions">
        <button type="button" data-action="fetch">获取可用模型</button>
        <button type="button" data-action="reset">恢复默认模型</button>
        <button type="button" data-action="add">+ 添加模型</button>
      </div><div class="model-picker" hidden></div><div class="model-list"></div></section>
      <output aria-live="polite"></output>
      <footer><button type="button" data-action="test">测试连通性</button>
        <button type="button" data-action="delete" class="delete" ${saved ? "" : "hidden"}>删除</button>
        <button type="submit" class="primary">保存线路</button></footer>
    </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form");
  const fields = form.elements;
  const list = form.querySelector(".model-list");
  const picker = form.querySelector(".model-picker");
  const message = form.querySelector("output");
  const button = action => form.querySelector('[data-action="' + action + '"]');
  for (const name of ["label", "id", "baseUrl", "wireApi", "retryPolicy"]) {
    if (saved) fields[name].value = saved[name];
  }
  fields.id.readOnly = Boolean(saved);
  fields.aliases.value = saved?.aliases.join(", ") ?? "";
  function updateKeyStatus() {
    const same = saved && fields.baseUrl.value.trim().replace(/\/+$/, "") === saved.baseUrl;
    fields.apiKey.placeholder = same && saved.keyConfigured ? saved.maskedKey : "sk-••••";
    form.querySelector("[data-key-status]").textContent = same && saved.keyConfigured ? "使用已保存的 API key" : "";
    form.querySelector("[data-admin]").hidden = fields.baseUrl.value.trim().replace(/\/+$/, "") !== "https://api.openai.com/v1";
    fields.adminKey.placeholder = same && saved.adminKeyConfigured ? saved.maskedAdminKey : "sk-admin-••••";
    form.querySelector("[data-admin-status]").textContent = same && saved.adminKeyConfigured ? "使用已保存的 Admin key" : "";
  }
  fields.baseUrl.oninput = updateKeyStatus;
  updateKeyStatus();
  function addModel(m) {
    const row = document.createElement("div");
    row.className = "model-row";
    row.innerHTML = `<label>模型别名<input required name="alias"></label><label>上游模型 ID<input required name="upstream"></label>
      <label>推理强度<select name="effort">${state.snapshot.allowedEfforts.map(e => `<option>${esc(e)}</option>`).join("")}</select></label>
      <button type="button" aria-label="移除模型">×</button>`;
    row.querySelector("[name=alias]").value = m.alias;
    row.querySelector("[name=upstream]").value = m.id;
    row.querySelector("select").value = m.effort;
    row.querySelector("button").onclick = () => row.remove();
    list.append(row);
  }
  (saved?.models ?? defaults).forEach(addModel);
  button("reset").onclick = () => { list.replaceChildren(); defaults.forEach(addModel); };
  button("add").onclick = () => addModel({ alias: "", id: "", effort: "high" });
  button("close").onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();

  async function perform(action) {
    const controls = [...form.querySelectorAll("button")];
    controls.forEach(el => { el.disabled = true; });
    message.textContent = "处理中…";
    try { await action(); }
    catch (err) { message.textContent = err.message; }
    finally { controls.forEach(el => { el.disabled = false; }); }
  }

  function probeArgs() {
    return { id: fields.id.value.trim() || "draft", draft: { baseUrl: fields.baseUrl.value,
      wireApi: fields.wireApi.value, retryPolicy: fields.retryPolicy.value, apiKey: fields.apiKey.value || undefined } };
  }
  button("test").onclick = () => perform(async () => {
    message.textContent = connectionText(await providerTool("test_provider", probeArgs()));
  });
  button("fetch").onclick = () => perform(async () => {
    const { models } = await providerTool("fetch_models", probeArgs());
    const existing = [...list.querySelectorAll("[name=upstream]")].map(el => el.value);
    picker.hidden = false;
    picker.innerHTML = models.map(id => `<label><input type="checkbox" value="${esc(id)}" ${existing.includes(id) ? "checked disabled" : ""}>${esc(id)}</label>`).join("") +
      '<button type="button">添加选中模型</button>';
    picker.querySelector("button").onclick = () => {
      for (const el of picker.querySelectorAll("input:checked:enabled")) addModel({ alias: el.value, id: el.value, effort: "high" });
      picker.hidden = true;
    };
    message.textContent = `获取到 ${models.length} 个模型`;
  });
  button("delete").onclick = () => {
    if (button("delete").textContent === "删除") {
      button("delete").textContent = "确认删除";
      message.textContent = "将删除此线路及其已保存的密钥。";
      return;
    }
    perform(async () => {
      const result = await providerTool("delete_provider", { id: saved.id });
      dialog.close();
      state.etag = null;
      await refreshData(false, result.defaultProvider);
    });
  };
  form.onsubmit = event => {
    event.preventDefault();
    perform(async () => {
      const data = Object.fromEntries(["id", "label", "baseUrl", "wireApi", "retryPolicy"].map(k => [k, fields[k].value.trim()]));
      if (!saved && state.snapshot.providers.some(p => p.id === data.id)) throw new Error("线路 ID 已存在。");
      data.aliases = fields.aliases.value.split(",").map(s => s.trim()).filter(Boolean);
      data.models = [...list.children].map(row => ({
        alias: row.querySelector("[name=alias]").value.trim(), id: row.querySelector("[name=upstream]").value.trim(),
        effort: row.querySelector("select").value
      }));
      if (fields.apiKey.value) data.apiKey = fields.apiKey.value;
      if (!form.querySelector("[data-admin]").hidden && fields.adminKey.value) data.adminKey = fields.adminKey.value;
      const { id } = await providerTool("save_provider", data);
      fields.apiKey.value = fields.adminKey.value = "";
      dialog.close();
      state.etag = null;
      await refreshData(false, id);
    });
  };
  dialog.showModal();
}

function bindEvents() {
  const snap = state.snapshot;
  const route = snap.providers.find(p => p.id === snap.viewedProvider);
  document.getElementById("view-provider").onchange = event => {
    state.showAllRequests = false;
    state.expandedJobId = null;
    state.etag = null;
    refreshData(false, event.target.value);
  };
  document.getElementById("new-provider").onclick = () => openProviderEditor(null);
  document.getElementById("manage-provider").onclick = async () => {
    if (route.auth === "api_key") return openProviderEditor(route);
    try { showToast(connectionText(await providerTool("test_provider", { id: route.id })), 3000); }
    catch (err) { showToast(err.message, 3000); }
  };
  document.getElementById("default-provider").onclick = async () => {
    try {
      await providerTool("set_default_provider", { id: route.id });
      state.etag = null;
      await refreshData(false, route.id);
    } catch (err) { showToast(err.message, 3000); }
  };
  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) refreshBtn.onclick = () => refreshData(true);

  document.getElementById("btn-transport").onclick = () => updateSetting({
    transportMode: snap.settings.transportMode === "stream-only" ? "ws-first" : "stream-only"
  });

  const antiDefBtn = document.getElementById("btn-antidef");
  if (antiDefBtn) {
    antiDefBtn.onclick = () => updateSetting({ antiDefensive: !Boolean(state.snapshot?.settings?.antiDefensive) });
  }

  const remoteBtn = document.getElementById("btn-remote");
  if (remoteBtn) {
    remoteBtn.onclick = () => updateSetting({ mergeRemote: !Boolean(state.snapshot?.settings?.mergeRemote) });
  }

  const toggleMore = () => {
    state.showAllRequests = !state.showAllRequests;
    render();
  };
  const topMore = document.getElementById("btn-toggle-more-top");
  if (topMore) topMore.onclick = toggleMore;
  const botMore = document.getElementById("btn-toggle-more-bottom");
  if (botMore) botMore.onclick = toggleMore;

  document.querySelectorAll(".seg-group").forEach((group) => {
    const key = group.getAttribute("data-setting");
    group.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.onclick = () => {
        const val = btn.getAttribute("data-val");
        if (key && val) updateSetting({ [key]: val });
      };
    });
  });

  document.querySelectorAll(".file-chip").forEach((btn) => {
    btn.onclick = async (event) => {
      event.stopPropagation();
      const uri = btn.getAttribute("data-file-uri");
      if (!uri) return;
      btn.disabled = true;
      try {
        await openFileInAuxPane(uri);
      } finally {
        btn.disabled = false;
      }
    };
  });

  document.querySelectorAll(".req-card").forEach((item) => {
    item.onclick = async (event) => {
      if (event.target?.closest?.(".req-detail")) return;
      const id = item.getAttribute("data-job-id");
      const source = item.getAttribute("data-job-source");
      if (state.expandedJobId === id) {
        state.expandedJobId = null;
        render();
        return;
      }
      state.expandedJobId = id;
      render();
      if (source === "plugin") {
        const req = state.snapshot?.recentRequests?.find((r) => r.id === id);
        const existing = state.jobDetails[id];
        const needsFetch =
          !existing ||
          isJobActiveStatus(req?.status) ||
          normalizeJobDetail(existing).isRunning;
        if (needsFetch) {
          await fetchJobDetail(id, { silent: true });
        }
      }
    };
  });
}

function triggerCatchupPoll() {
  if (document.hidden) return;
  const snap = state.snapshot;
  if (!snap) return;
  clearLivePoll();
  if (hasRunningLocalPluginJob(snap)) {
    void runLivePollTick("running");
  } else if (needsRemoteReconnectPoll(snap)) {
    void runLivePollTick("remote");
  } else {
    void runLivePollTick("idle");
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearLivePoll();
    return;
  }
  triggerCatchupPoll();
});

window.addEventListener("focus", () => {
  triggerCatchupPoll();
});

function clearFallbackInitTimer() {
  if (fallbackInitTimer) {
    clearTimeout(fallbackInitTimer);
    fallbackInitTimer = null;
  }
}

function scheduleFallbackInit(delayMs) {
  clearFallbackInitTimer();
  if (state.snapshot) return;
  fallbackInitTimer = setTimeout(() => {
    fallbackInitTimer = null;
    if (!state.snapshot) {
      void refreshData(false, undefined, true);
    }
  }, delayMs);
}

app.ontoolinput = () => {
  initialToolInputSeen = true;
  state.loading = true;
  if (!state.snapshot) {
    render();
    // Safety net: if host never delivers ontoolresult within 5s, pull via app-only refresh.
    scheduleFallbackInit(5000);
  }
};

app.ontoolcancelled = () => {
  initialToolInputSeen = false;
  clearFallbackInitTimer();
  state.loading = false;
  const wasRefreshing = state.refreshing;
  activeVisibleRefreshSeq = 0;
  state.refreshing = false;
  if (!state.snapshot) {
    state.toast = "加载已取消";
    render();
  } else if (wasRefreshing) {
    state.toast = "刷新已取消";
    render();
    scheduleToastClear("刷新已取消", 2400);
  } else {
    showToast("刷新已取消");
  }
};

app.ontoolresult = (result) => {
  initialToolInputSeen = false;
  clearFallbackInitTimer();
  state.loading = false;
  const wasRefreshing = state.refreshing;
  activeVisibleRefreshSeq = 0;
  state.refreshing = false;
  const sc = result?.structuredContent;
  if (sc?.unchanged) {
    if (typeof sc.etag === "string") state.etag = sc.etag;
    if (wasRefreshing) render();
    else scheduleLivePoll();
    return;
  }
  if (sc) {
    refreshSeq++;
    state.snapshot = sc;
    if (typeof sc.etag === "string") state.etag = sc.etag;
    render();
  } else if (wasRefreshing || !state.snapshot) {
    if (!state.snapshot) {
      state.toast = result?.isError ? (result?.content?.[0]?.text || "加载监控数据失败") : "未收到结构化监控数据";
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

// Paint loading skeleton immediately so the frame is never blank while handshaking.
render();

(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    // Avoid racing the host's initial codex_dashboard ontoolresult delivery,
    // while keeping a safety fallback even if ontoolinput was seen.
    if (!state.snapshot) {
      scheduleFallbackInit(initialToolInputSeen ? 5000 : 250);
    }
  } catch (err) {
    state.loading = false;
    state.toast = err?.message ? `连接宿主失败：${err.message}` : "连接宿主失败";
    render();
  }
})();
