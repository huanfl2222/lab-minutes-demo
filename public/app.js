import {
  splitSourceSentences,
  computeHighlightRanges,
  normalizeTaskForEditor,
  isTaskPending,
  computeTriageSummary,
  findNextPendingTaskId,
  resolveEffectiveEngineInfo,
  createAsyncGuard,
  applyAiProposalToTask,
  applyAllAiProposals,
  createBoardControllerState,
  mergeBoardTaskIntoRun
} from './uiState.js';

const PRESETS = [
  {
    group: 'business',
    name: '1. 正常例会（零人工）',
    desc: '分工日期齐全，全自动核验归档',
    title: '第 11 周课题组例会（正常输入）',
    rawText: '小王负责在本周五前完成系统原型设计。小李负责下周一前整理用户访谈记录。陈同学周三前提交接口测试报告。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    group: 'business',
    name: '2. 缺失归属（一键拍板）',
    desc: '防张冠李戴，AI建议待认领或点选',
    title: '第 12 周课题组例会（信息缺失验收）',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    group: 'business',
    name: '3. 排期变更（AI推荐拍板）',
    desc: 'AI自动识别最新截止日，一键拍板',
    title: '原型排期会（日期冲突）',
    rawText: '小王负责周五前交原型。原型截止时间改为周一。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    group: 'business',
    name: '4. 双重变更（AI推荐拍板）',
    desc: '负责人与排期变更，AI预拟方案',
    title: '开题筹备会（双重冲突）',
    rawText: '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    group: 'fault',
    name: '5. 字段改名拦截',
    desc: '拦截 assignee 并自动修正',
    title: '异常格式拦截测试（字段改名）',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: true, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    group: 'fault',
    name: '6. 漏项串用证据拦截',
    desc: '拦截节点二漏项并串用全文',
    title: '上下游任务对齐校验测试',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: true, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    group: 'fault',
    name: '7. 服务超时重试恢复',
    desc: '全局 1 次重试后恢复',
    title: '服务超时重试恢复测试',
    rawText: '小王负责在2026/12/25前提交报告。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'once' }
  },
  {
    group: 'fault',
    name: '8. 持续超时回退人工',
    desc: '达重试上限停止调用转人工',
    title: '服务持续超时回退测试',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'always' }
  }
];

const STATUS_LABELS = {
  completed: '已拍板归档',
  needs_review: '待拍板确认',
  manual_fallback: '异常回退人工',
  no_tasks: '未发现待办',
  verified: '已自动核验',
  needs_owner: '待拍板归属',
  conflict: '待拍板变更',
  manual_confirmed: '已拍板确认'
};

const NODE_TYPE_LABELS = {
  ai: 'AI节点',
  program: '程序校验',
  decision: '分支路由',
  control: '重试控制',
  storage: '持久化',
  human: '人工确认'
};

const MODE_LABELS = {
  'local-llm': '本地大模型 (Qwen3-8B)',
  'live-llm': '云端大模型 API',
  'demo-mock': '离线演示引擎 (demo-mock)'
};

let currentRun = null;
let latestHealth = null;
let hasUnsavedChanges = false;
let filterPendingOnly = false;
let pendingBgRun = null;
let runningTimerId = null;
let toastTimer = null;
let lastHighlightKey = '';
let lastHighlightIdx = -1;
let lastJumpedTaskId = null;
let isComposingInput = false;
let activeEditingTaskId = null;
const expandedEditTaskIds = new Set();
const customOwnerInputIds = new Set();
const customDueInputIds = new Set();
const rowProposals = new Map();
const asyncGuard = createAsyncGuard();

const el = {
  healthPills: document.getElementById('healthPills'),
  localLlmMeta: document.getElementById('localLlmMeta'),
  localLlmStateTag: document.getElementById('localLlmStateTag'),
  startLocalGpuBtn: document.getElementById('startLocalGpuBtn'),
  startLocalCpuBtn: document.getElementById('startLocalCpuBtn'),
  stopLocalBtn: document.getElementById('stopLocalBtn'),
  localLlmError: document.getElementById('localLlmError'),
  localLlmLogs: document.getElementById('localLlmLogs'),
  engineSelect: document.getElementById('engineSelect'),
  presetButtons: document.getElementById('presetButtons'),
  faultPresetButtons: document.getElementById('faultPresetButtons'),
  analyzeForm: document.getElementById('analyzeForm'),
  meetingTitle: document.getElementById('meetingTitle'),
  rawText: document.getElementById('rawText'),
  faultBox: document.getElementById('faultBox'),
  simInvalidFormat: document.getElementById('simInvalidFormat'),
  simMisassign: document.getElementById('simMisassign'),
  simDropStitch: document.getElementById('simDropStitch'),
  simSilentConflict: document.getElementById('simSilentConflict'),
  simTimeout: document.getElementById('simTimeout'),
  submitBtn: document.getElementById('submitBtn'),
  clearBtn: document.getElementById('clearBtn'),
  formError: document.getElementById('formError'),
  historyFilter: document.getElementById('historyFilter'),
  historyList: document.getElementById('historyList'),
  refreshHistoryBtn: document.getElementById('refreshHistoryBtn'),
  unsavedBadge: document.getElementById('unsavedBadge'),
  exportActions: document.getElementById('exportActions'),
  copyMdBtn: document.getElementById('copyMdBtn'),
  downloadMdLink: document.getElementById('downloadMdLink'),
  downloadCsvLink: document.getElementById('downloadCsvLink'),
  runIdBadge: document.getElementById('runIdBadge'),
  runningPanel: document.getElementById('runningPanel'),
  runningTitle: document.getElementById('runningTitle'),
  runningTimer: document.getElementById('runningTimer'),
  runningEngineLine: document.getElementById('runningEngineLine'),
  runningEtaLine: document.getElementById('runningEtaLine'),
  runningTimeoutLine: document.getElementById('runningTimeoutLine'),
  bgResultNotice: document.getElementById('bgResultNotice'),
  bgResultText: document.getElementById('bgResultText'),
  viewBgResultBtn: document.getElementById('viewBgResultBtn'),
  dismissBgResultBtn: document.getElementById('dismissBgResultBtn'),
  emptyResultState: document.getElementById('emptyResultState'),
  resultWorkspace: document.getElementById('resultWorkspace'),
  statusBanner: document.getElementById('statusBanner'),
  signoffBar: document.getElementById('signoffBar'),
  signoffTitle: document.getElementById('signoffTitle'),
  signoffSubtitle: document.getElementById('signoffSubtitle'),
  approveAllAiBtn: document.getElementById('approveAllAiBtn'),
  prefillAllAiBtn: document.getElementById('prefillAllAiBtn'),
  triageBar: document.getElementById('triageBar'),
  triageCounts: document.getElementById('triageCounts'),
  filterAllTasksBtn: document.getElementById('filterAllTasksBtn'),
  filterPendingTasksBtn: document.getElementById('filterPendingTasksBtn'),
  jumpNextPendingBtn: document.getElementById('jumpNextPendingBtn'),
  highlightStatusHint: document.getElementById('highlightStatusHint'),
  highlightAllBtn: document.getElementById('highlightAllBtn'),
  clearHighlightBtn: document.getElementById('clearHighlightBtn'),
  sourceTextDisplay: document.getElementById('sourceTextDisplay'),
  tasksCard: document.getElementById('tasksCard'),
  tasksTableBody: document.getElementById('tasksTableBody'),
  addTaskRowBtn: document.getElementById('addTaskRowBtn'),
  reviewerNote: document.getElementById('reviewerNote'),
  confirmBtn: document.getElementById('confirmBtn'),
  confirmWarning: document.getElementById('confirmWarning'),
  confirmFeedback: document.getElementById('confirmFeedback'),
  techDetailsBox: document.getElementById('techDetailsBox'),
  metricsGrid: document.getElementById('metricsGrid'),
  traceTimeline: document.getElementById('traceTimeline'),
  traceSummaryHint: document.getElementById('traceSummaryHint'),
  promptsCatalog: document.getElementById('promptsCatalog'),
  guardDialog: document.getElementById('guardDialog'),
  guardDialogTitle: document.getElementById('guardDialogTitle'),
  guardDialogBody: document.getElementById('guardDialogBody'),
  guardDialogActions: document.getElementById('guardDialogActions'),
  toast: document.getElementById('toast'),
  boardNavBadge: document.getElementById('boardNavBadge'),
  boardPendingNotice: document.getElementById('boardPendingNotice'),
  boardPendingText: document.getElementById('boardPendingText'),
  boardIncludePending: document.getElementById('boardIncludePending'),
  boardGoWorkbenchBtn: document.getElementById('boardGoWorkbenchBtn'),
  boardCopyMdBtn: document.getElementById('boardCopyMdBtn'),
  boardDownloadCsvLink: document.getElementById('boardDownloadCsvLink'),
  boardRefreshBtn: document.getElementById('boardRefreshBtn'),
  boardKpiGrid: document.getElementById('boardKpiGrid'),
  boardActiveOwnerHint: document.getElementById('boardActiveOwnerHint'),
  boardWorkloadGrid: document.getElementById('boardWorkloadGrid'),
  boardViewKanbanBtn: document.getElementById('boardViewKanbanBtn'),
  boardViewListBtn: document.getElementById('boardViewListBtn'),
  boardMeetingFilter: document.getElementById('boardMeetingFilter'),
  boardSearchInput: document.getElementById('boardSearchInput'),
  boardOpenOnly: document.getElementById('boardOpenOnly'),
  boardSyncBadge: document.getElementById('boardSyncBadge'),
  boardResetFiltersBtn: document.getElementById('boardResetFiltersBtn'),
  boardLiveAnnouncer: document.getElementById('boardLiveAnnouncer'),
  boardError: document.getElementById('boardError'),
  boardEmptyState: document.getElementById('boardEmptyState'),
  boardEmptyTitle: document.getElementById('boardEmptyTitle'),
  boardEmptyDesc: document.getElementById('boardEmptyDesc'),
  boardEmptyActionBtn: document.getElementById('boardEmptyActionBtn'),
  boardKanbanView: document.getElementById('boardKanbanView'),
  kanbanCountTodo: document.getElementById('kanbanCountTodo'),
  kanbanCountProgress: document.getElementById('kanbanCountProgress'),
  kanbanCountDone: document.getElementById('kanbanCountDone'),
  kanbanColTodo: document.getElementById('kanbanColTodo'),
  kanbanColProgress: document.getElementById('kanbanColProgress'),
  kanbanColDone: document.getElementById('kanbanColDone'),
  boardListView: document.getElementById('boardListView'),
  boardListBody: document.getElementById('boardListBody'),
  boardTasksPanel: document.querySelector('.board-tasks-panel'),
  claimDialog: document.getElementById('claimDialog'),
  claimDialogForm: document.getElementById('claimDialogForm'),
  claimDialogTaskTitle: document.getElementById('claimDialogTaskTitle'),
  claimDialogChipsWrap: document.getElementById('claimDialogChipsWrap'),
  claimDialogChips: document.getElementById('claimDialogChips'),
  claimDialogInput: document.getElementById('claimDialogInput'),
  claimDialogError: document.getElementById('claimDialogError'),
  claimDialogCancelBtn: document.getElementById('claimDialogCancelBtn'),
  claimDialogSubmitBtn: document.getElementById('claimDialogSubmitBtn')
};

const boardCtrl = createBoardControllerState();
let boardSearchTimer = null;
let latestBoardData = null;
let activeClaimContext = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function setDirty(dirty) {
  hasUnsavedChanges = Boolean(dirty);
  el.unsavedBadge.hidden = !hasUnsavedChanges;
  if (hasUnsavedChanges) {
    asyncGuard.markEdited();
  }
}

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 3000);
}

// R04: 页面关闭前拦截未保存编辑
window.addEventListener('beforeunload', (e) => {
  if (hasUnsavedChanges) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// R04: 统一弹窗确认工具（支持保存并继续 / 放弃修改 / 取消，以及删除确认）
function openGuardDialog({ title, body, buttons }) {
  return new Promise((resolve) => {
    if (!el.guardDialog || typeof el.guardDialog.showModal !== 'function') {
      resolve(window.confirm(`${title}\n\n${body}`) ? buttons[0].value : 'cancel');
      return;
    }
    el.guardDialogTitle.textContent = title;
    el.guardDialogBody.textContent = body;
    el.guardDialogActions.innerHTML = '';

    const finish = (val) => {
      if (el.guardDialog.open) el.guardDialog.close();
      resolve(val);
    };

    for (const btnCfg of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn btn-sm ${btnCfg.className || 'btn-ghost'}`;
      btn.textContent = btnCfg.label;
      btn.addEventListener('click', () => finish(btnCfg.value));
      el.guardDialogActions.appendChild(btn);
    }

    const onCancel = (e) => {
      e.preventDefault();
      el.guardDialog.removeEventListener('cancel', onCancel);
      finish('cancel');
    };
    el.guardDialog.addEventListener('cancel', onCancel, { once: true });
    el.guardDialog.showModal();
  });
}

async function confirmLeaveUnsaved(actionDesc) {
  if (!hasUnsavedChanges || !currentRun) return true;
  const choice = await openGuardDialog({
    title: '当前有未保存的人工核验修改',
    body: `您即将${actionDesc}，但当前记录「${currentRun.title}」的表格或备注修改尚未保存。请选择处理方式：`,
    buttons: [
      { label: '保存并继续', value: 'save', className: 'btn-primary' },
      { label: '放弃修改并继续', value: 'discard', className: 'btn-danger-icon' },
      { label: '取消留在此页', value: 'cancel', className: 'btn-ghost' }
    ]
  });
  if (choice === 'cancel') return false;
  if (choice === 'discard') {
    // CR09: 放弃修改时立即从 currentRun 恢复已保存内容，避免后续请求失败时 DOM 残留未保存数据
    renderRunResult(currentRun);
    return true;
  }
  if (choice === 'save') {
    return await performSaveConfirmation();
  }
  return false;
}

function switchTab(target, { cancelPendingNav = true } = {}) {
  if (cancelPendingNav) {
    boardCtrl.cancelNav();
  }
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === target));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
  if (target === 'board') {
    loadBoard();
  }
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.dataset.tab);
  });
});

function renderPresets() {
  const renderGroup = (container, items) => {
    if (!container) return;
    container.innerHTML = items
      .map(
        ({ preset, idx }) => `
          <button type="button" class="preset-btn" data-preset="${idx}">
            <strong>${escapeHtml(preset.name)}</strong>
            <span>${escapeHtml(preset.desc)}</span>
          </button>
        `
      )
      .join('');

    container.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = PRESETS[Number(btn.dataset.preset)];
        el.meetingTitle.value = preset.title;
        el.rawText.value = preset.rawText;
        el.simInvalidFormat.checked = preset.simulate.invalidFormatOnce;
        el.simMisassign.checked = preset.simulate.misassignOwnerOnce;
        el.simDropStitch.checked = preset.simulate.dropTaskAndStitchOnce;
        el.simSilentConflict.checked = preset.simulate.silentConflictPickOnce;
        el.simTimeout.value = preset.simulate.timeoutMode;
        const hasFault =
          preset.simulate.invalidFormatOnce ||
          preset.simulate.misassignOwnerOnce ||
          preset.simulate.dropTaskAndStitchOnce ||
          preset.simulate.silentConflictPickOnce ||
          preset.simulate.timeoutMode !== 'none';
        el.faultBox.open = hasFault;
      });
    });
  };

  const indexed = PRESETS.map((preset, idx) => ({ preset, idx }));
  renderGroup(el.presetButtons, indexed.filter((x) => x.preset.group === 'business'));
  renderGroup(el.faultPresetButtons, indexed.filter((x) => x.preset.group === 'fault'));
}

function renderLocalLlmPanel(st) {
  if (!st) return;
  const stateMap = {
    ready: { text: '已就绪', cls: 'tag-success' },
    starting: { text: '加载模型中...', cls: 'tag-retrying' },
    stopped: { text: '未启动', cls: 'tag-warning' },
    error: { text: '启动异常', cls: 'tag-failed' }
  };
  const badge = stateMap[st.state] || stateMap.stopped;
  el.localLlmStateTag.className = `tag ${badge.cls}`;
  el.localLlmStateTag.textContent = badge.text;

  const modelInfo = st.modelExists ? `${st.modelName}.gguf (${st.modelSizeGB} GB)` : '未检测到 GGUF 模型';
  const binInfo = st.binaryExists ? `${st.runtimeType || '本地引擎已就绪'}` : '未安装本地推理引擎';
  el.localLlmMeta.textContent = `${modelInfo} · ${binInfo}${st.ready ? ` · ${st.device}` : ''}`;

  el.startLocalGpuBtn.hidden = st.ready;
  el.startLocalCpuBtn.hidden = st.ready;
  el.stopLocalBtn.hidden = !st.ready && !st.managedByApp;

  const canStart = st.modelExists && st.binaryExists && st.state !== 'starting';
  el.startLocalGpuBtn.disabled = !canStart;
  el.startLocalCpuBtn.disabled = !canStart;

  if (st.lastError) {
    el.localLlmError.textContent = st.lastError;
    el.localLlmError.hidden = false;
  } else {
    el.localLlmError.hidden = true;
  }

  el.localLlmLogs.textContent = st.logs && st.logs.length > 0 ? st.logs.join('\n') : '尚未产生运行日志';
}

async function loadHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    latestHealth = data;
    const isReal = data.mode === 'local-llm' || data.mode === 'live-llm';
    el.healthPills.innerHTML = `
      <span class="pill ${isReal ? 'pill-live' : 'pill-neutral'}">
        服务状态：${escapeHtml(MODE_LABELS[data.mode] || data.mode)}
      </span>
      <span class="pill pill-neutral">模型：${escapeHtml(data.model)}</span>
      <span class="pill pill-neutral">修正上限：${data.maxRepairAttempts} 次 / 全局超时重试：${data.maxTimeoutRetries} 次</span>
    `;
    renderLocalLlmPanel(data.localLlm);
    if (data.localLlm?.ready && el.engineSelect.value === 'demo-mock') {
      el.engineSelect.value = 'local-llm';
    }
  } catch {
    el.healthPills.innerHTML = `<span class="pill pill-neutral">后端服务未连接</span>`;
  }
}

async function startLocalLlm(gpuLayers) {
  el.startLocalGpuBtn.disabled = true;
  el.startLocalCpuBtn.disabled = true;
  el.localLlmError.hidden = true;
  el.localLlmStateTag.className = 'tag tag-retrying';
  el.localLlmStateTag.textContent = '加载模型中（约 10–30 秒）...';
  showToast('正在加载 Qwen3-8B-Q4_K_M 模型到内存/核显，请稍候...');

  try {
    const res = await fetch('/api/local-llm/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gpuLayers })
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || '启动本地模型失败');
    }
    renderLocalLlmPanel(data);
    el.engineSelect.value = 'local-llm';
    await loadHealth();
    showToast(`✅ 本地 ${data.modelName} 已就绪（${data.device}），已自动切换引擎！`);
  } catch (err) {
    el.localLlmError.textContent = err.message;
    el.localLlmError.hidden = false;
    await loadHealth();
  }
}

el.startLocalGpuBtn.addEventListener('click', () => startLocalLlm(99));
el.startLocalCpuBtn.addEventListener('click', () => startLocalLlm(0));
el.stopLocalBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/local-llm/stop', { method: 'POST' });
    const data = await res.json();
    renderLocalLlmPanel(data);
    if (el.engineSelect.value === 'local-llm') {
      el.engineSelect.value = 'demo-mock';
    }
    await loadHealth();
    showToast('已停止本地推理服务并释放内存');
  } catch (err) {
    showToast(`停止失败：${err.message}`);
  }
});

async function loadPromptsCatalog() {
  try {
    const res = await fetch('/api/prompts');
    const data = await res.json();
    const prompts = data.prompts || [];
    el.promptsCatalog.innerHTML = prompts
      .map(
        (item) => `
          <div class="prompt-card">
            <h4>${escapeHtml(item.name)}</h4>
            <p class="prompt-role">${escapeHtml(item.role)}</p>
            <details open>
              <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--primary);">System Prompt</summary>
              <pre class="trace-pre">${escapeHtml(item.prompt.system)}</pre>
            </details>
          </div>
        `
      )
      .join('');
  } catch {
    el.promptsCatalog.innerHTML = `<div class="empty-hint">提示词目录加载失败</div>`;
  }
}

async function loadHistory() {
  try {
    const filter = el.historyFilter.value || 'all';
    const res = await fetch(`/api/runs?status=${encodeURIComponent(filter)}`);
    const data = await res.json();
    const runs = data.runs || [];
    if (runs.length === 0) {
      el.historyList.innerHTML = `<div class="empty-hint">当前筛选条件下暂无历史记录。</div>`;
      return;
    }

    el.historyList.innerHTML = runs
      .map((r) => {
        const active = currentRun && currentRun.id === r.id ? 'active' : '';
        const timeStr = new Date(r.createdAt).toLocaleString('zh-CN', { hour12: false });
        return `
          <div class="history-item ${active}" data-run-id="${escapeHtml(r.id)}" data-run-title="${escapeHtml(r.title)}">
            <div class="history-top">
              <span>${escapeHtml(r.title)}</span>
              <span class="tag tag-${escapeHtml(r.status)}">${escapeHtml(STATUS_LABELS[r.status] || r.status)}</span>
            </div>
            <div class="history-bottom">
              <div class="history-meta">
                ${timeStr} · ${escapeHtml(r.model || r.mode)} · ${r.tasks.length} 项
              </div>
              <button type="button" class="btn-danger-icon js-del-run" data-del-id="${escapeHtml(r.id)}" data-del-title="${escapeHtml(r.title)}" title="删除此条记录">删除</button>
            </div>
          </div>
        `;
      })
      .join('');

    el.historyList.querySelectorAll('.history-item').forEach((item) => {
      item.addEventListener('click', async (e) => {
        if (e.target.closest('.js-del-run')) return;
        const id = item.dataset.runId;
        if (currentRun && currentRun.id === id) return;

        // R04: 切换历史记录前拦截未保存编辑
        const okToLeave = await confirmLeaveUnsaved(`切换到历史记录「${item.dataset.runTitle}」`);
        if (!okToLeave) return;

        // R05 & CR01: 同时校验请求序号与编辑版本；若加载期间发生新编辑则保留工作区并提示
        const token = asyncGuard.beginHistoryLoad();
        const resp = await fetch(`/api/runs/${encodeURIComponent(id)}`);
        if (!asyncGuard.canApplyHistoryLoad(token)) {
          if (hasUnsavedChanges) {
            showToast('检测到您在加载期间修改了当前记录，已取消切换以保护编辑');
          }
          return;
        }
        if (resp.ok) {
          const record = await resp.json();
          if (!asyncGuard.canApplyHistoryLoad(token)) {
            if (hasUnsavedChanges) {
              showToast('检测到您在加载期间修改了当前记录，已取消切换以保护编辑');
            }
            return;
          }
          renderRunResult(record);
          loadHistory();
        } else {
          showToast('加载该历史记录失败');
        }
      });
    });

    el.historyList.querySelectorAll('.js-del-run').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.delId;
        const title = btn.dataset.delTitle || id;
        const isCurrent = Boolean(currentRun && currentRun.id === id);

        // R04: 删除前强制确认（若是当前正在编辑的记录额外提醒）
        const choice = await openGuardDialog({
          title: '确认删除历史记录',
          body: isCurrent && hasUnsavedChanges
            ? `记录「${title}」当前仍有未保存的核验修改，删除后将永久丢失且无法恢复，确定删除吗？`
            : `确定永久删除历史记录「${title}」吗？删除后无法恢复。`,
          buttons: [
            { label: '确认删除', value: 'delete', className: 'btn-danger-icon' },
            { label: '取消', value: 'cancel', className: 'btn-ghost' }
          ]
        });
        if (choice !== 'delete') return;

        const resp = await fetch(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (resp.ok) {
          if (currentRun && currentRun.id === id) {
            currentRun = null;
            asyncGuard.markViewChanged(null);
            setDirty(false);
            el.resultWorkspace.hidden = true;
            el.emptyResultState.hidden = false;
            el.exportActions.hidden = true;
            el.runIdBadge.textContent = '未运行';
          }
          showToast('已删除历史记录');
          loadHistory();
          loadBoard();
        }
      });
    });
  } catch {
    el.historyList.innerHTML = `<div class="empty-hint">加载历史记录失败</div>`;
  }
}

/**
 * R12: 区间计算 + DOM 节点一次性渲染高亮，支持平滑滚动与重复匹配循环切换
 */
function renderSourceWithHighlight(rawText, evidences = [], { focusCycleKey = null } = {}) {
  const source = String(rawText || '');
  const ranges = computeHighlightRanges(source, evidences);

  el.sourceTextDisplay.textContent = '';
  if (ranges.length === 0) {
    el.sourceTextDisplay.textContent = source;
    lastHighlightKey = '';
    lastHighlightIdx = -1;
    el.highlightStatusHint.textContent = '点击任务行「定位证据」可自动滚动并高亮原句';
    return;
  }

  let activeIdx = 0;
  if (focusCycleKey) {
    if (focusCycleKey === lastHighlightKey) {
      activeIdx = (lastHighlightIdx + 1) % ranges.length;
    } else {
      activeIdx = 0;
    }
    lastHighlightKey = focusCycleKey;
    lastHighlightIdx = activeIdx;
  } else {
    lastHighlightKey = '';
    lastHighlightIdx = -1;
  }

  const frag = document.createDocumentFragment();
  let cursor = 0;
  let activeMark = null;

  ranges.forEach((r, idx) => {
    if (r.start > cursor) {
      frag.appendChild(document.createTextNode(source.slice(cursor, r.start)));
    }
    const mark = document.createElement('mark');
    mark.className = idx === activeIdx && focusCycleKey ? 'ev-highlight ev-active' : 'ev-highlight';
    mark.textContent = r.text;
    if (idx === activeIdx && focusCycleKey) {
      activeMark = mark;
    }
    frag.appendChild(mark);
    cursor = r.end;
  });

  if (cursor < source.length) {
    frag.appendChild(document.createTextNode(source.slice(cursor)));
  }

  el.sourceTextDisplay.appendChild(frag);

  if (activeMark) {
    activeMark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.highlightStatusHint.textContent =
      ranges.length > 1
        ? `已定位第 ${activeIdx + 1}/${ranges.length} 处匹配（再次点击可切换下一处）`
        : '已滚动定位到对应原文证据';
  } else {
    el.highlightStatusHint.textContent = `已高亮全部 ${ranges.length} 处原文证据`;
  }
}

function updateTriageBar({ reapplyFilter = true } = {}) {
  const tasks = collectEditedTasks();
  const s = computeTriageSummary(tasks);
  el.triageCounts.innerHTML = `
    <span class="tag ${s.conflictCount > 0 ? 'tag-conflict' : 'tag-verified'}">待拍板变更：${s.conflictCount} 项</span>
    <span class="tag ${s.missingOwnerCount > 0 ? 'tag-needs_owner' : 'tag-verified'}">待拍板归属：${s.missingOwnerCount} 项</span>
    <span class="tag tag-verified">已明确/已拍板：${s.doneCount} 项</span>
  `;
  el.filterPendingTasksBtn.textContent = `仅看待拍板 (${s.pendingCount})`;
  el.jumpNextPendingBtn.disabled = s.pendingCount === 0;

  if (el.signoffBar) {
    if (s.pendingCount > 0) {
      el.signoffBar.hidden = false;
      el.signoffTitle.textContent = `🤖 AI 已为您预拟 ${s.pendingCount} 项拍板方案（无需手动填写）`;
      el.signoffSubtitle.textContent =
        s.conflictCount > 0
          ? '已根据后文变更指令自动筛选推荐方案；您可直接点击右侧「一键采纳并拍板」，或点选下方候选标签调整。'
          : '原文未指派负责人的任务已默认建议「暂不指派（待认领）」；可直接一键拍板归档，或点选参会人指派。';
    } else {
      el.signoffBar.hidden = true;
    }
  }

  if (reapplyFilter) {
    applyRowFilter();
  }
}

function applyRowFilter() {
  const rows = Array.from(el.tasksTableBody.querySelectorAll('tr[data-task-id]'));
  let visibleCount = 0;
  for (const tr of rows) {
    const task = readRowToTask(tr, 0);
    // CR03: 正在输入或中文组合输入中的行始终保持可见，避免首字符输入后行消失失焦
    const isActivelyEditing = activeEditingTaskId && tr.dataset.taskId === activeEditingTaskId;
    const show = !filterPendingOnly || isTaskPending(task) || isActivelyEditing;
    tr.hidden = !show;
    if (show) visibleCount += 1;
  }
  const existingNotice = el.tasksTableBody.querySelector('tr.filter-empty-row');
  if (existingNotice) existingNotice.remove();
  if (rows.length > 0 && visibleCount === 0 && filterPendingOnly) {
    const tr = document.createElement('tr');
    tr.className = 'filter-empty-row';
    tr.innerHTML = `<td colspan="6" class="empty-hint">🎉 全部待拍板项已处理完成！点击下方「确认拍板并归档」即可完成保存。</td>`;
    el.tasksTableBody.appendChild(tr);
  }
}

function formatProposalSummary(proposal) {
  if (!proposal) return '';
  const parts = [];
  if (proposal.recommendedOwner) {
    parts.push(`负责人：${proposal.recommendedOwner}`);
  } else if (proposal.ownerUnassigned) {
    parts.push('负责人：暂不指派（待认领）');
  }
  if (proposal.recommendedDueDate) {
    parts.push(`截止：${proposal.recommendedDueDate}`);
  } else if (proposal.noDueDate) {
    parts.push('截止：暂不设截止日');
  }
  return parts.join(' ｜ ') || '按 AI 建议拍板';
}

function renderTaskRows(tasks, rawText) {
  if (!tasks || tasks.length === 0) {
    el.tasksTableBody.innerHTML = `
      <tr class="empty-table-row">
        <td colspan="6" class="empty-hint">暂无待办任务（如原文遗漏或处于人工回退模式，可点击右上角「+ 手动新增任务」补充）</td>
      </tr>
    `;
    updateTriageBar();
    return;
  }

  const sourceSentences = splitSourceSentences(rawText);

  el.tasksTableBody.innerHTML = tasks
    .map((rawTask, idx) => {
      const t = normalizeTaskForEditor(rawTask);
      if (t.aiProposal) {
        rowProposals.set(t.id, t.aiProposal);
      } else if (!rowProposals.has(t.id)) {
        rowProposals.set(t.id, null);
      }
      const proposal = t.aiProposal || rowProposals.get(t.id) || null;
      const conflictTypes = t.conflictTypes;
      const hasOwnerConflict = conflictTypes.includes('owner');
      const hasDueConflict = conflictTypes.includes('dueDate');
      const pending = isTaskPending(t);
      const isEditMode = t.isManualNew || expandedEditTaskIds.has(t.id);
      const statusLabel = STATUS_LABELS[t.status] || t.status;

      // 优先级列：默认清爽徽章，微调/新增时为下拉框
      const prioCellHtml = isEditMode
        ? `
          <select class="cell-input priority-select js-priority">
            <option value="P0" ${t.priority === 'P0' ? 'selected' : ''}>P0</option>
            <option value="P1" ${t.priority === 'P1' ? 'selected' : ''}>P1</option>
            <option value="P2" ${t.priority === 'P2' ? 'selected' : ''}>P2</option>
          </select>
        `
        : `
          <span class="prio-badge prio-${escapeHtml(t.priority)}">${escapeHtml(t.priority)}</span>
          <input type="hidden" class="js-priority" value="${escapeHtml(t.priority)}" />
        `;

      // 任务描述列：默认清爽文本，微调/新增时为输入框
      const titleCellHtml = isEditMode
        ? `<input class="cell-input js-title" type="text" value="${escapeHtml(t.title)}" placeholder="请输入任务描述（必填）" />`
        : `
          <div class="readonly-title">${escapeHtml(t.title)}</div>
          <input type="hidden" class="js-title" value="${escapeHtml(t.title)}" />
        `;

      // 负责人列：待拍板时用零打字候选 Chips；已明确且未点微调时用清爽只读胶囊
      const needsOwnerChoice = hasOwnerConflict || (!t.owner && !t.ownerUnassignedConfirmed);
      const ownerCandidates = Array.isArray(proposal?.ownerCandidates) ? proposal.ownerCandidates : [];
      const hasCustomOwnerVal = Boolean(t.owner && !ownerCandidates.includes(t.owner));
      const showOwnerInput = isEditMode || customOwnerInputIds.has(t.id) || (needsOwnerChoice && hasCustomOwnerVal);

      let ownerCellHtml = '';
      if (isEditMode) {
        ownerCellHtml = `
          <input
            class="cell-input js-owner ${!t.owner && !t.ownerUnassignedConfirmed ? 'missing-owner' : ''}"
            type="text"
            value="${escapeHtml(t.owner ?? '')}"
            placeholder="${hasOwnerConflict ? '冲突待拍板' : '输入负责人，或点选暂不指派'}"
          />
          <div class="decision-chips" style="margin-top:5px;">
            ${ownerCandidates
              .map(
                (c) => `
                  <button type="button" class="decision-chip js-pick-owner ${t.owner === c ? 'chip-active' : proposal?.recommendedOwner === c ? 'chip-recommended' : ''}" data-value="${escapeHtml(c)}">
                    ${proposal?.recommendedOwner === c ? '★ ' : ''}${escapeHtml(c)}
                  </button>
                `
              )
              .join('')}
            <button type="button" class="decision-chip js-pick-owner-unassigned ${t.ownerUnassignedConfirmed ? 'chip-active' : proposal?.ownerUnassigned ? 'chip-recommended' : ''}">
              暂不指派/待认领
            </button>
          </div>
        `;
      } else if (needsOwnerChoice) {
        ownerCellHtml = `
          <div class="decision-chips">
            ${ownerCandidates
              .map((c) => {
                const isRec = proposal?.recommendedOwner === c;
                const isAct = t.owner === c;
                return `
                  <button type="button" class="decision-chip js-pick-owner ${isAct ? 'chip-active' : isRec ? 'chip-recommended' : ''}" data-value="${escapeHtml(c)}">
                    ${isRec ? '★ ' : ''}${escapeHtml(c)}${isRec ? '（推荐）' : ''}
                  </button>
                `;
              })
              .join('')}
            <button type="button" class="decision-chip js-pick-owner-unassigned ${t.ownerUnassignedConfirmed ? 'chip-active' : proposal?.ownerUnassigned ? 'chip-recommended' : ''}">
              ${proposal?.ownerUnassigned ? '★ 暂不指派（推荐）' : '暂不指派/待认领'}
            </button>
            <button type="button" class="decision-chip chip-custom js-toggle-custom-owner">✎ 自定义</button>
          </div>
          <input
            class="cell-input js-owner ${!t.owner && !t.ownerUnassignedConfirmed ? 'missing-owner' : ''}"
            type="text"
            value="${escapeHtml(t.owner ?? '')}"
            placeholder="输入其他负责人姓名"
            ${showOwnerInput ? '' : 'hidden'}
          />
        `;
      } else {
        const ownerBadge = t.owner
          ? `<span class="readonly-pill pill-owner">${escapeHtml(t.owner)}</span>`
          : `
            <div class="no-due-badge-row" style="margin-top:0;">
              <span class="readonly-pill pill-unassigned">暂不指派（已拍板）</span>
              <button type="button" class="btn-link js-revoke-unassigned" style="font-size:11px;">撤销</button>
            </div>
          `;
        ownerCellHtml = `
          ${ownerBadge}
          <input class="cell-input js-owner" type="text" value="${escapeHtml(t.owner ?? '')}" hidden />
        `;
      }

      // 截止日期列：有日期冲突时提供候选 Chips；否则默认清爽只读胶囊
      const dueCandidates = Array.isArray(proposal?.dueDateCandidates) ? proposal.dueDateCandidates : [];
      const hasCustomDueVal = Boolean(t.dueDate && !dueCandidates.includes(t.dueDate));
      const showDueInput = isEditMode || customDueInputIds.has(t.id) || (hasDueConflict && hasCustomDueVal);

      let dueCellHtml = '';
      if (isEditMode) {
        const dueResolveHtml = hasDueConflict
          ? `
            <label class="due-resolve-check">
              <input type="checkbox" class="js-no-due-confirm" ${t.noDueDateConfirmed ? 'checked' : ''} />
              <span>裁决为暂不设截止日</span>
            </label>
          `
          : t.noDueDateConfirmed
            ? `
              <div class="no-due-badge-row">
                <span>已裁决：暂不设截止日</span>
                <button type="button" class="btn-link js-revoke-no-due" style="font-size:11px;">撤销</button>
              </div>
            `
            : '';
        dueCellHtml = `
          <input
            class="cell-input js-due ${hasDueConflict && !t.dueDate && !t.noDueDateConfirmed ? 'missing-owner' : ''}"
            type="text"
            value="${escapeHtml(t.dueDate ?? '')}"
            placeholder="${hasDueConflict ? '冲突待拍板' : t.noDueDateConfirmed ? '已裁决暂不设日期' : '未明确'}"
          />
          ${dueResolveHtml}
        `;
      } else if (hasDueConflict) {
        dueCellHtml = `
          <div class="decision-chips">
            ${dueCandidates
              .map((d) => {
                const isRec = proposal?.recommendedDueDate === d;
                const isAct = t.dueDate === d;
                return `
                  <button type="button" class="decision-chip js-pick-due ${isAct ? 'chip-active' : isRec ? 'chip-recommended' : ''}" data-value="${escapeHtml(d)}">
                    ${isRec ? '★ ' : ''}${escapeHtml(d)}${isRec ? '（推荐）' : ''}
                  </button>
                `;
              })
              .join('')}
            <button type="button" class="decision-chip js-pick-no-due ${t.noDueDateConfirmed ? 'chip-active' : ''}">
              暂不设截止日
            </button>
            <button type="button" class="decision-chip chip-custom js-toggle-custom-due">✎ 自定义</button>
          </div>
          <input
            class="cell-input js-due ${!t.dueDate && !t.noDueDateConfirmed ? 'missing-owner' : ''}"
            type="text"
            value="${escapeHtml(t.dueDate ?? '')}"
            placeholder="输入其他截止时间"
            ${showDueInput ? '' : 'hidden'}
          />
        `;
      } else {
        const dueBadge = t.dueDate
          ? `<span class="readonly-pill">${escapeHtml(t.dueDate)}</span>`
          : t.noDueDateConfirmed
            ? `
              <div class="no-due-badge-row" style="margin-top:0;">
                <span>已裁决：暂不设截止日</span>
                <button type="button" class="btn-link js-revoke-no-due" style="font-size:11px;">撤销</button>
              </div>
            `
            : `<span class="readonly-pill pill-muted">未设截止日</span>`;
        dueCellHtml = `
          ${dueBadge}
          <input class="cell-input js-due" type="text" value="${escapeHtml(t.dueDate ?? '')}" hidden />
        `;
      }

      // 原文证据 + AI 建议卡片
      const aiProposalHtml =
        pending && proposal
          ? `
            <div class="ai-proposal-box">
              <div class="ai-proposal-head">
                <span class="ai-proposal-rec">🤖 AI 推荐：${escapeHtml(formatProposalSummary(proposal))}</span>
                <button type="button" class="btn btn-sm btn-primary js-accept-proposal" style="padding:2px 8px;font-size:11px;">采纳此项</button>
              </div>
              <div class="ai-proposal-reason">${escapeHtml(proposal.reason || '')}</div>
            </div>
          `
          : '';

      const conflictHtml = t.conflictNote
        ? `
          <details class="conflict-details">
            <summary>查看原文冲突详情</summary>
            <div class="conflict-box">⚠️ ${escapeHtml(t.conflictNote)}</div>
          </details>
        `
        : '';

      const evidenceCellHtml = t.isManualNew
        ? `
          <select class="cell-input js-evidence-select">
            <option value="">（手动补充，不绑定原句）</option>
            ${sourceSentences
              .map(
                (s) =>
                  `<option value="${escapeHtml(s)}" ${t.evidence === s ? 'selected' : ''}>${escapeHtml(s)}</option>`
              )
              .join('')}
          </select>
          <input type="hidden" class="js-evidence" value="${escapeHtml(t.evidence || '')}" />
        `
        : `
          <div class="evidence-quote">${escapeHtml(t.evidence || '（无原文证据）')}</div>
          <input type="hidden" class="js-evidence" value="${escapeHtml(t.evidence || '')}" />
          ${t.evidence ? `<button type="button" class="locate-btn" data-ev="${escapeHtml(t.evidence)}">在原文中定位证据</button>` : ''}
          ${aiProposalHtml}
          ${conflictHtml}
        `;

      return `
        <tr
          class="${!pending && !isEditMode ? 'row-readonly' : ''}"
          data-row-idx="${idx}"
          data-task-id="${escapeHtml(t.id)}"
          data-status="${escapeHtml(t.status)}"
          data-conflict-note="${escapeHtml(t.conflictNote || '')}"
          data-conflict-types="${escapeHtml(JSON.stringify(conflictTypes))}"
          data-no-due-confirmed="${t.noDueDateConfirmed ? '1' : '0'}"
          data-owner-unassigned-confirmed="${t.ownerUnassignedConfirmed ? '1' : '0'}"
          data-manual-new="${t.isManualNew ? '1' : '0'}"
        >
          <td>${prioCellHtml}</td>
          <td>${titleCellHtml}</td>
          <td>${ownerCellHtml}</td>
          <td>${dueCellHtml}</td>
          <td>${evidenceCellHtml}</td>
          <td>
            <div class="status-cell">
              <span class="tag tag-${escapeHtml(t.status)}">${escapeHtml(statusLabel)}</span>
              <div class="row-action-links">
                ${
                  !t.isManualNew
                    ? `<button type="button" class="btn-link js-toggle-edit" style="font-size:11.5px;">${isEditMode ? '完成微调' : '微调'}</button>`
                    : ''
                }
                <button type="button" class="btn-danger-icon js-remove-row">移除</button>
              </div>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  // 辅助：更新单行数据并原地重绘，避免整页跳动
  const mutateTaskAndRerender = (taskId, mutator, { markDirty = true } = {}) => {
    const updatedList = collectEditedTasks().map((item) => (item.id === taskId ? mutator(item) : item));
    renderTaskRows(updatedList, rawText);
    if (markDirty) setDirty(true);
  };

  el.tasksTableBody.querySelectorAll('.locate-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      const key = `${tr?.dataset.taskId || ''}:${btn.dataset.ev}`;
      renderSourceWithHighlight(rawText, [btn.dataset.ev], { focusCycleKey: key });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-accept-proposal').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      if (!taskId) return;
      customOwnerInputIds.delete(taskId);
      customDueInputIds.delete(taskId);
      mutateTaskAndRerender(taskId, (item) => applyAiProposalToTask(item));
      showToast('已采纳该项 AI 建议，核对无误可点击底部「确认拍板并归档」');
    });
  });

  el.tasksTableBody.querySelectorAll('.js-pick-owner').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      const val = btn.dataset.value || '';
      if (!taskId || !val) return;
      customOwnerInputIds.delete(taskId);
      mutateTaskAndRerender(taskId, (item) => {
        const nextTypes = (item.conflictTypes || []).filter((c) => c !== 'owner');
        const next = {
          ...item,
          owner: val,
          ownerUnassignedConfirmed: false,
          conflictTypes: nextTypes
        };
        if (!isTaskPending(next)) next.status = 'manual_confirmed';
        return next;
      });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-pick-owner-unassigned').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      if (!taskId) return;
      customOwnerInputIds.delete(taskId);
      mutateTaskAndRerender(taskId, (item) => {
        const nextTypes = (item.conflictTypes || []).filter((c) => c !== 'owner');
        const next = {
          ...item,
          owner: null,
          ownerUnassignedConfirmed: true,
          conflictTypes: nextTypes
        };
        if (!isTaskPending(next)) next.status = 'manual_confirmed';
        return next;
      });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-revoke-unassigned').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      if (!taskId) return;
      mutateTaskAndRerender(taskId, (item) => ({
        ...item,
        owner: null,
        ownerUnassignedConfirmed: false,
        status: 'needs_owner'
      }));
      showToast('已撤销「暂不指派」拍板，请重新点选或保存');
    });
  });

  el.tasksTableBody.querySelectorAll('.js-pick-due').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      const val = btn.dataset.value || '';
      if (!taskId || !val) return;
      customDueInputIds.delete(taskId);
      mutateTaskAndRerender(taskId, (item) => {
        const nextTypes = (item.conflictTypes || []).filter((c) => c !== 'dueDate');
        const next = {
          ...item,
          dueDate: val,
          noDueDateConfirmed: false,
          conflictTypes: nextTypes
        };
        if (!isTaskPending(next)) next.status = 'manual_confirmed';
        return next;
      });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-pick-no-due').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      if (!taskId) return;
      customDueInputIds.delete(taskId);
      mutateTaskAndRerender(taskId, (item) => {
        const nextTypes = (item.conflictTypes || []).filter((c) => c !== 'dueDate');
        const next = {
          ...item,
          dueDate: null,
          noDueDateConfirmed: true,
          conflictTypes: nextTypes
        };
        if (!isTaskPending(next)) next.status = 'manual_confirmed';
        return next;
      });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-toggle-custom-owner').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      const taskId = tr?.dataset.taskId;
      if (!taskId) return;
      customOwnerInputIds.add(taskId);
      const input = tr.querySelector('.js-owner');
      if (input) {
        input.hidden = false;
        input.focus();
      }
    });
  });

  el.tasksTableBody.querySelectorAll('.js-toggle-custom-due').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      const taskId = tr?.dataset.taskId;
      if (!taskId) return;
      customDueInputIds.add(taskId);
      const input = tr.querySelector('.js-due');
      if (input) {
        input.hidden = false;
        input.focus();
      }
    });
  });

  el.tasksTableBody.querySelectorAll('.js-toggle-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      if (!taskId) return;
      if (expandedEditTaskIds.has(taskId)) {
        expandedEditTaskIds.delete(taskId);
      } else {
        expandedEditTaskIds.add(taskId);
      }
      renderTaskRows(collectEditedTasks(), rawText);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-evidence-select').forEach((sel) => {
    sel.addEventListener('change', () => {
      const tr = sel.closest('tr');
      const hidden = tr?.querySelector('.js-evidence');
      if (hidden) hidden.value = sel.value;
      renderSourceWithHighlight(rawText, sel.value ? [sel.value] : [], {
        focusCycleKey: sel.value ? `manual:${sel.value}` : null
      });
      setDirty(true);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-title, .js-priority').forEach((input) => {
    input.addEventListener('input', () => {
      input.closest('tr')?.classList.remove('row-error-flash');
      setDirty(true);
    });
    input.addEventListener('change', () => setDirty(true));
  });

  // CR03: 追踪焦点与中文输入法组合状态，仅在离开该行后重算筛选隐藏，绝不打断输入
  el.tasksTableBody.querySelectorAll('tr[data-task-id]').forEach((tr) => {
    tr.addEventListener('focusin', () => {
      activeEditingTaskId = tr.dataset.taskId || null;
    });
    tr.addEventListener('compositionstart', () => {
      isComposingInput = true;
    });
    tr.addEventListener('compositionend', () => {
      isComposingInput = false;
    });
    tr.addEventListener('focusout', (e) => {
      const nextTarget = e.relatedTarget;
      if (nextTarget && tr.contains(nextTarget)) return;
      if (activeEditingTaskId === tr.dataset.taskId) {
        activeEditingTaskId = null;
      }
      if (!isComposingInput) {
        applyRowFilter();
      }
    });
  });

  el.tasksTableBody.querySelectorAll('.js-owner').forEach((input) => {
    input.addEventListener('input', () => {
      const tr = input.closest('tr');
      if (input.value.trim() && tr) {
        tr.dataset.ownerUnassignedConfirmed = '0';
      }
      input.classList.toggle('missing-owner', !input.value.trim() && tr?.dataset.ownerUnassignedConfirmed !== '1');
      setDirty(true);
      updateTriageBar({ reapplyFilter: false });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-due').forEach((input) => {
    input.addEventListener('input', () => {
      const tr = input.closest('tr');
      const noDueCheck = tr?.querySelector('.js-no-due-confirm');
      if (input.value.trim()) {
        if (noDueCheck) noDueCheck.checked = false;
        if (tr) tr.dataset.noDueConfirmed = '0';
        const badgeRow = tr?.querySelector('.no-due-badge-row');
        if (badgeRow) badgeRow.remove();
      }
      const types = JSON.parse(tr?.dataset.conflictTypes || '[]');
      const isNoDue = tr?.dataset.noDueConfirmed === '1';
      const stillNeedsDue = types.includes('dueDate') && !input.value.trim() && !isNoDue;
      input.classList.toggle('missing-owner', stillNeedsDue);
      setDirty(true);
      updateTriageBar({ reapplyFilter: false });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-no-due-confirm').forEach((chk) => {
    chk.addEventListener('change', () => {
      const tr = chk.closest('tr');
      const dueInput = tr?.querySelector('.js-due');
      if (tr) tr.dataset.noDueConfirmed = chk.checked ? '1' : '0';
      if (chk.checked && dueInput) {
        dueInput.value = '';
        dueInput.classList.remove('missing-owner');
      } else if (dueInput && !dueInput.value.trim()) {
        dueInput.classList.add('missing-owner');
      }
      setDirty(true);
      updateTriageBar({ reapplyFilter: false });
    });
  });

  el.tasksTableBody.querySelectorAll('.js-revoke-no-due').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.closest('tr')?.dataset.taskId;
      if (!taskId) return;
      mutateTaskAndRerender(taskId, (item) => ({
        ...item,
        dueDate: null,
        noDueDateConfirmed: false
      }));
      showToast('已撤销「暂不设截止日」裁决，请记得保存');
    });
  });

  el.tasksTableBody.querySelectorAll('.js-remove-row').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      if (tr && tr.dataset.taskId === lastJumpedTaskId) {
        lastJumpedTaskId = null;
      }
      tr?.remove();
      setDirty(true);
      if (el.tasksTableBody.querySelectorAll('tr[data-task-id]').length === 0) {
        renderTaskRows([], rawText);
      } else {
        updateTriageBar();
      }
    });
  });

  updateTriageBar();
}

function readRowToTask(tr, idx) {
  let conflictTypes = [];
  try {
    conflictTypes = JSON.parse(tr.dataset.conflictTypes || '[]');
  } catch {
    conflictTypes = [];
  }
  const noDueCheck = tr.querySelector('.js-no-due-confirm');
  const dueVal = tr.querySelector('.js-due').value.trim() || null;
  const ownerVal = tr.querySelector('.js-owner').value.trim() || null;
  // R02: 没有复选框时继承 data-no-due-confirmed 原值；填写了新日期时明确撤销为 false
  const noDueConfirmed = dueVal
    ? false
    : noDueCheck
      ? Boolean(noDueCheck.checked)
      : tr.dataset.noDueConfirmed === '1';

  const ownerUnassignedConfirmed = ownerVal ? false : tr.dataset.ownerUnassignedConfirmed === '1';

  const evSelect = tr.querySelector('.js-evidence-select');
  const evVal = evSelect ? evSelect.value.trim() : tr.querySelector('.js-evidence').value.trim();
  const id = tr.dataset.taskId || `task-${idx + 1}`;

  return {
    id,
    priority: tr.querySelector('.js-priority').value || 'P1',
    title: tr.querySelector('.js-title').value.trim(),
    owner: ownerVal,
    dueDate: dueVal,
    evidence: evVal,
    status: tr.dataset.status || 'needs_owner',
    conflictNote: tr.dataset.conflictNote || null,
    conflictTypes,
    noDueDateConfirmed: noDueConfirmed,
    ownerUnassignedConfirmed,
    aiProposal: rowProposals.get(id) || null,
    isManualNew: tr.dataset.manualNew === '1'
  };
}

function collectEditedTasks() {
  const rows = Array.from(el.tasksTableBody.querySelectorAll('tr[data-task-id]'));
  return rows.map((tr, idx) => readRowToTask(tr, idx));
}

function renderRunResult(record) {
  currentRun = record;
  lastJumpedTaskId = null;
  activeEditingTaskId = null;
  expandedEditTaskIds.clear();
  customOwnerInputIds.clear();
  customDueInputIds.clear();
  rowProposals.clear();
  asyncGuard.markViewChanged(record.id);
  setDirty(false);
  filterPendingOnly = false;
  el.filterAllTasksBtn.classList.add('active');
  el.filterPendingTasksBtn.classList.remove('active');

  el.emptyResultState.hidden = true;
  el.resultWorkspace.hidden = false;
  el.exportActions.hidden = false;
  el.confirmFeedback.hidden = true;
  el.confirmWarning.hidden = true;
  el.reviewerNote.value = '';
  el.runIdBadge.textContent = `${record.mode} · ${record.model || '-'} · ${record.id}`;

  el.downloadMdLink.href = `/api/runs/${encodeURIComponent(record.id)}/export?format=md`;
  el.downloadCsvLink.href = `/api/runs/${encodeURIComponent(record.id)}/export?format=csv`;

  const m = record.metrics || {};
  const speedText = m.tokensPerSecond ? ` · ${m.tokensPerSecond} tok/s` : '';
  const evDisplay =
    m.evidenceMatchRate === null || m.evidenceMatchRate === undefined
      ? '—'
      : `${(m.evidenceMatchRate * 100).toFixed(0)}%`;
  const evSub =
    m.evidenceMatchRate === null || m.evidenceMatchRate === undefined
      ? '无待办项'
      : '原文子串精确核验';

  el.metricsGrid.innerHTML = `
    <div class="metric-card">
      <div class="metric-label">证据匹配率</div>
      <div class="metric-value">${evDisplay}</div>
      <div class="metric-sub">${evSub}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">首次格式合格率</div>
      <div class="metric-value">${((m.firstPassFormatRate || 0) * 100).toFixed(0)}%</div>
      <div class="metric-sub">自动修正：${m.repairAttempts || 0} 次</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">模型调用次数</div>
      <div class="metric-value">${m.llmCallCount || 0} 次</div>
      <div class="metric-sub">全局超时重试：${m.timeoutRetries || 0} 次</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">端到端耗时 / Token</div>
      <div class="metric-value">${m.totalDurationMs || 0} ms</div>
      <div class="metric-sub">${m.estimatedTokens || 0} tokens${speedText}</div>
    </div>
  `;

  const statusTitles = {
    completed: '✅ 全部任务已核验拍板并归档',
    no_tasks: 'ℹ️ 未发现待办任务（原文中未识别到具体行动项）',
    needs_review: '🤖 AI 已完成结构化提取与建议拟定，请核对下方待拍板项（支持一键拍板，无需手填）',
    manual_fallback: '🛑 触发异常回退机制：已停止继续调用模型，保留任务框架供人工处理'
  };
  const reasonsHtml =
    record.reviewReasons && record.reviewReasons.length > 0
      ? `<ul>${record.reviewReasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`
      : '';

  el.statusBanner.className = `status-banner ${record.status}`;
  el.statusBanner.innerHTML = `
    <strong>${statusTitles[record.status] || record.status}</strong>
    ${reasonsHtml}
  `;

  renderSourceWithHighlight(record.rawText, []);
  renderTaskRows(record.tasks || [], record.rawText);

  // R16: 有自动修正、超时重试或异常回退时自动展开技术详情，否则默认收起聚焦人工核验
  const shouldOpenTech = (m.repairAttempts || 0) > 0 || (m.timeoutRetries || 0) > 0 || record.status === 'manual_fallback';
  el.techDetailsBox.open = shouldOpenTech;

  el.traceSummaryHint.textContent = `${record.trace.length} 步 · ${record.mode} (${record.model || '-'}) · ${m.totalDurationMs || 0} ms`;
  el.traceTimeline.innerHTML = record.trace
    .map((step, idx) => {
      const typeLabel = NODE_TYPE_LABELS[step.type] || step.type;
      const detailBlock = step.detail
        ? `
          <details class="trace-detail">
            <summary>查看本节点输入 / 输出与校验详情</summary>
            <pre class="trace-pre">${escapeHtml(JSON.stringify(step.detail, null, 2))}</pre>
          </details>
        `
        : '';

      return `
        <li class="trace-step">
          <div class="trace-head">
            <div class="trace-title">
              <span>${idx + 1}.</span>
              <span class="node-type">${escapeHtml(typeLabel)}</span>
              <span>${escapeHtml(step.label)}</span>
            </div>
            <div>
              <span class="tag tag-${escapeHtml(step.status)}">${escapeHtml(step.status)}</span>
              <span class="hint-text" style="margin-left:6px;">${step.durationMs} ms</span>
            </div>
          </div>
          <div class="trace-summary">${escapeHtml(step.summary)}</div>
          ${detailBlock}
        </li>
      `;
    })
    .join('');
}

// R06: 启动/停止长耗时分析状态面板
function showRunningPanel(selectedEngine) {
  const info = resolveEffectiveEngineInfo(selectedEngine, latestHealth);
  el.runningTitle.textContent = info.isSlow
    ? '正在执行 6 节点 AI 核验流水线（实时等待模型响应）...'
    : '正在执行 6 节点核验工作流...';
  el.runningEngineLine.textContent = `实际执行引擎：${info.label}`;
  el.runningEtaLine.textContent = `预计耗时：${info.expectedRange}`;
  el.runningTimeoutLine.textContent = info.timeoutNote;
  el.runningTimer.textContent = '已等待 0s';
  el.runningPanel.hidden = false;

  const startedAt = Date.now();
  if (runningTimerId) clearInterval(runningTimerId);
  runningTimerId = setInterval(() => {
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    el.runningTimer.textContent = `已等待 ${sec}s`;
  }, 500);
}

function hideRunningPanel() {
  if (runningTimerId) {
    clearInterval(runningTimerId);
    runningTimerId = null;
  }
  el.runningPanel.hidden = true;
}

el.viewBgResultBtn.addEventListener('click', async () => {
  if (!pendingBgRun) return;
  const ok = await confirmLeaveUnsaved(`切换到最新分析结果「${pendingBgRun.title}」`);
  if (!ok) return;
  const target = pendingBgRun;
  pendingBgRun = null;
  el.bgResultNotice.hidden = true;
  renderRunResult(target);
  loadHistory();
});

el.dismissBgResultBtn.addEventListener('click', () => {
  pendingBgRun = null;
  el.bgResultNotice.hidden = true;
});

el.filterAllTasksBtn.addEventListener('click', () => {
  filterPendingOnly = false;
  el.filterAllTasksBtn.classList.add('active');
  el.filterPendingTasksBtn.classList.remove('active');
  applyRowFilter();
});

el.filterPendingTasksBtn.addEventListener('click', () => {
  filterPendingOnly = true;
  el.filterPendingTasksBtn.classList.add('active');
  el.filterAllTasksBtn.classList.remove('active');
  applyRowFilter();
});

// R16 & CR05: 循环定位下一项待处理任务（记录上次定位 ID，支持遍历所有待处理项）
el.jumpNextPendingBtn.addEventListener('click', () => {
  const tasks = collectEditedTasks();
  const nextId = findNextPendingTaskId(tasks, lastJumpedTaskId);
  if (!nextId) {
    showToast('当前已无待处理项');
    return;
  }
  lastJumpedTaskId = nextId;
  const rows = Array.from(el.tasksTableBody.querySelectorAll('tr[data-task-id]'));
  const targetRow = rows.find((tr) => tr.dataset.taskId === nextId);
  if (!targetRow) return;

  targetRow.hidden = false;
  targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
  targetRow.classList.add('row-focus-pulse');
  setTimeout(() => targetRow.classList.remove('row-focus-pulse'), 1400);

  const task = readRowToTask(targetRow, 0);
  const firstChip = targetRow.querySelector('.decision-chip');
  if (firstChip) {
    firstChip.focus();
  } else {
    const inputToFocus = !task.owner && !task.ownerUnassignedConfirmed
      ? targetRow.querySelector('.js-owner')
      : targetRow.querySelector('.js-due');
    inputToFocus?.focus();
  }
});

// v0.6.0: 一键采纳全部 AI 建议并直接拍板归档（1 次点击，零手动打字）
el.approveAllAiBtn.addEventListener('click', async () => {
  if (!currentRun) return;
  const applied = applyAllAiProposals(collectEditedTasks());
  customOwnerInputIds.clear();
  customDueInputIds.clear();
  renderTaskRows(applied, currentRun.rawText);
  if (!el.reviewerNote.value.trim()) {
    el.reviewerNote.value = '采纳 AI 预判建议并一键拍板';
  }
  await performSaveConfirmation();
});

// v0.6.0: 仅预填 AI 建议到清单，供用户再点选微调后拍板
el.prefillAllAiBtn.addEventListener('click', () => {
  if (!currentRun) return;
  const applied = applyAllAiProposals(collectEditedTasks());
  customOwnerInputIds.clear();
  customDueInputIds.clear();
  renderTaskRows(applied, currentRun.rawText);
  setDirty(true);
  showToast('已预填全部 AI 建议，核对无误后点击底部「确认拍板并归档」');
});

el.highlightAllBtn.addEventListener('click', () => {
  if (!currentRun) return;
  const allEvidences = collectEditedTasks().map((t) => t.evidence).filter(Boolean);
  renderSourceWithHighlight(currentRun.rawText, allEvidences);
});

el.clearHighlightBtn.addEventListener('click', () => {
  if (!currentRun) return;
  renderSourceWithHighlight(currentRun.rawText, []);
});

el.reviewerNote.addEventListener('input', () => {
  if (currentRun) setDirty(true);
});

function guardUnsavedBeforeExport(e) {
  if (!hasUnsavedChanges) return true;
  if (e) e.preventDefault();
  el.confirmWarning.textContent =
    '⚠️ 您在任务表格或备注中有尚未保存的修改！请先点击「人工确认并保存结果」，再导出 Markdown / CSV 清单。';
  el.confirmWarning.hidden = false;
  el.confirmWarning.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  showToast('请先保存当前编辑后再导出');
  return false;
}

el.downloadMdLink.addEventListener('click', (e) => guardUnsavedBeforeExport(e));
el.downloadCsvLink.addEventListener('click', (e) => guardUnsavedBeforeExport(e));

// R13: 复制 Markdown 前严格校验 HTTP 状态，避免把错误响应写入剪贴板
el.copyMdBtn.addEventListener('click', async (e) => {
  if (!currentRun) return;
  if (!guardUnsavedBeforeExport(e)) return;
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(currentRun.id)}/export?format=md`);
    if (!res.ok) {
      let errMsg = `导出接口返回 HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson?.message) errMsg = errJson.message;
      } catch {
        // ignore
      }
      throw new Error(errMsg);
    }
    const md = await res.text();
    if (!md.trim()) throw new Error('导出的 Markdown 内容为空');
    await navigator.clipboard.writeText(md);
    showToast('已复制 Markdown 任务清单到剪贴板');
  } catch (err) {
    el.confirmWarning.textContent = `复制失败：${err.message}`;
    el.confirmWarning.hidden = false;
    showToast(`复制失败：${err.message}`);
  }
});

el.analyzeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.formError.hidden = true;
  const rawText = el.rawText.value.trim();
  if (!rawText) {
    el.formError.textContent = '请输入会议纪要原文后再运行工作流。';
    el.formError.hidden = false;
    return;
  }

  // R04: 重新运行分析前检查当前记录是否有未保存修改
  const okToProceed = await confirmLeaveUnsaved('开始新的会议纪要分析');
  if (!okToProceed) return;

  const engine = el.engineSelect.value;
  const analyzeToken = asyncGuard.beginAnalyze();
  el.submitBtn.disabled = true;
  el.submitBtn.textContent = '正在执行 6 节点核验工作流...';
  showRunningPanel(engine);

  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: el.meetingTitle.value.trim(),
        rawText,
        engine,
        simulate: {
          invalidFormatOnce: el.simInvalidFormat.checked,
          misassignOwnerOnce: el.simMisassign.checked,
          dropTaskAndStitchOnce: el.simDropStitch.checked,
          silentConflictPickOnce: el.simSilentConflict.checked,
          timeoutMode: el.simTimeout.value
        }
      })
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || '请求失败');
    }

    await loadHistory();
    loadBoard();

    // R05: 若等待期间用户已切换或编辑了其他记录，不强制覆盖其工作区，改为弹出非侵入式查看提示
    if (asyncGuard.shouldAutoRenderAnalyzeResult(analyzeToken)) {
      pendingBgRun = null;
      el.bgResultNotice.hidden = true;
      renderRunResult(data);
      showToast(`工作流执行完成（${data.mode} / ${data.model || '-'}）`);
    } else {
      pendingBgRun = data;
      el.bgResultText.textContent = `后台分析「${data.title}」已完成并保存到历史记录（当前工作区未被覆盖）。`;
      el.bgResultNotice.hidden = false;
      showToast('后台分析已完成，点击上方提示可切换查看');
    }
  } catch (err) {
    el.formError.textContent = `运行失败：${err.message}`;
    el.formError.hidden = false;
  } finally {
    hideRunningPanel();
    el.submitBtn.disabled = false;
    el.submitBtn.textContent = '运行 6 节点 AI 核验工作流';
  }
});

el.clearBtn.addEventListener('click', () => {
  el.meetingTitle.value = '';
  el.rawText.value = '';
  el.simInvalidFormat.checked = false;
  el.simMisassign.checked = false;
  el.simDropStitch.checked = false;
  el.simSilentConflict.checked = false;
  el.simTimeout.value = 'none';
  el.formError.hidden = true;
});

el.addTaskRowBtn.addEventListener('click', () => {
  if (!currentRun) return;
  const currentRows = collectEditedTasks();
  const nextIndex = currentRows.length + 1;
  currentRows.push({
    id: `task-manual-${Date.now().toString(36)}-${nextIndex}`,
    title: '',
    owner: null,
    dueDate: null,
    priority: 'P1',
    evidence: '',
    status: 'needs_owner',
    conflictNote: null,
    conflictTypes: [],
    noDueDateConfirmed: false,
    isManualNew: true
  });
  renderTaskRows(currentRows, currentRun.rawText);
  setDirty(true);
  // 自动聚焦到新行的任务标题输入框
  const allRows = el.tasksTableBody.querySelectorAll('tr[data-task-id]');
  const lastRow = allRows[allRows.length - 1];
  lastRow?.querySelector('.js-title')?.focus();
});

function setTasksCardLocked(locked) {
  el.tasksCard.classList.toggle('is-saving', locked);
  el.tasksCard.querySelectorAll('input, select, button').forEach((ctrl) => {
    ctrl.disabled = locked;
  });
  if (el.approveAllAiBtn) el.approveAllAiBtn.disabled = locked;
  if (el.prefillAllAiBtn) el.prefillAllAiBtn.disabled = locked;
}

async function performSaveConfirmation() {
  if (!currentRun) return false;
  const saveToken = asyncGuard.beginSave(currentRun.id);
  setTasksCardLocked(true);
  el.confirmFeedback.hidden = true;
  el.confirmWarning.hidden = true;

  try {
    const tasks = collectEditedTasks();
    const res = await fetch(`/api/runs/${encodeURIComponent(currentRun.id)}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tasks,
        reviewerNote: el.reviewerNote.value.trim(),
        baseUpdatedAt: currentRun.updatedAt || null
      })
    });
    const updated = await res.json();

    // CR02: 过期或已切换/已新编辑的响应不得覆盖状态、不得清除脏状态，也不得放行“保存并继续”
    if (!asyncGuard.canApplySaveResult(saveToken)) {
      return false;
    }

    // R01: 检测到看板或其他窗口更新了此记录（如负责人已被认领），弹出冲突处理框避免静默覆盖
    if (res.status === 409 && updated?.error === 'VERSION_CONFLICT') {
      el.confirmWarning.textContent = `版本冲突：${updated.message}`;
      el.confirmWarning.hidden = false;
      const choice = await openGuardDialog({
        title: '检测到记录已被跨周看板更新',
        body: `${updated.message}。点击「加载最新记录」可查看最新认领/进度状态；若需保留当前手改内容，请选「留在此页核对」。`,
        buttons: [
          { label: '加载最新记录', value: 'reload', className: 'btn-primary' },
          { label: '留在此页核对', value: 'stay', className: 'btn-ghost' }
        ]
      });
      if (choice === 'reload' && updated.latestRecord) {
        renderRunResult(updated.latestRecord);
        await loadHistory();
        loadBoard();
        showToast('已刷新至最新会议记录');
      }
      return false;
    }

    if (!res.ok) {
      el.confirmWarning.textContent = `保存失败：${updated.message || '请检查任务字段是否完整'}`;
      el.confirmWarning.hidden = false;
      if (typeof updated.rowIndex === 'number') {
        const rows = el.tasksTableBody.querySelectorAll('tr[data-task-id]');
        const badRow = rows[updated.rowIndex];
        if (badRow) {
          badRow.hidden = false;
          badRow.classList.add('row-error-flash');
          badRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const fieldSel =
            updated.field === 'title'
              ? '.js-title'
              : updated.field === 'owner'
                ? '.js-owner'
                : updated.field === 'dueDate'
                  ? '.js-due'
                  : '.js-title';
          badRow.querySelector(fieldSel)?.focus();
        }
      }
      return false;
    }

    renderRunResult(updated);
    if (updated.status === 'completed' || updated.status === 'no_tasks') {
      el.confirmFeedback.textContent = '✅ 已保存人工确认结果并持久化至 data/runs.json！';
      el.confirmFeedback.hidden = false;
      showToast('人工确认已完成并保存');
    } else {
      el.confirmWarning.textContent = `⚠️ 编辑已保存，但仍有待处理项（${updated.reviewReasons.join('；')}），整单保持「待人工确认」状态。`;
      el.confirmWarning.hidden = false;
      showToast('已保存编辑，仍有未裁决冲突或缺失负责人');
    }
    await loadHistory();
    loadBoard();
    return true;
  } catch (err) {
    if (asyncGuard.canApplySaveResult(saveToken)) {
      el.confirmWarning.textContent = `保存失败：${err.message}`;
      el.confirmWarning.hidden = false;
    }
    return false;
  } finally {
    setTasksCardLocked(false);
    updateTriageBar({ reapplyFilter: false });
  }
}

// =========================================================================
// v0.7.0: 跨周例会任务看板与成员负载控制器
// =========================================================================

const BOARD_LOAD_LABELS = {
  high: '负载偏高',
  normal: '负载适中',
  light: '负载较轻',
  idle: '已清空'
};

const BOARD_PROGRESS_LABELS = {
  todo: '待办',
  in_progress: '进行中',
  done: '已完成'
};

const BOARD_PROGRESS_TAG_CLASS = {
  todo: 'tag-needs_owner',
  in_progress: 'tag-retrying',
  done: 'tag-verified'
};

const RESERVED_OWNER_INPUTS = new Set(['__unassigned__', '__custom__']);

function buildBoardQueryParams(filtersObj) {
  const f = filtersObj || boardCtrl.getCommittedFilters();
  const params = new URLSearchParams();
  if (f.owner) params.set('owner', f.owner);
  if (f.priority) params.set('priority', f.priority);
  if (f.progress) params.set('progress', f.progress);
  if (f.runId) params.set('runId', f.runId);
  if (f.q) params.set('q', f.q);
  if (f.includePending) params.set('includePending', 'true');
  return params;
}

function hasActiveBoardFilters(filtersObj) {
  const f = filtersObj || boardCtrl.getCommittedFilters();
  return Boolean(f.owner || f.priority || f.progress || f.runId || f.q);
}

function formatShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function announceBoardStatus(msg) {
  if (!el.boardLiveAnnouncer) return;
  el.boardLiveAnnouncer.textContent = '';
  requestAnimationFrame(() => {
    if (el.boardLiveAnnouncer) el.boardLiveAnnouncer.textContent = msg;
  });
}

function getBoardCopyLabel(filtersObj) {
  const f = filtersObj || boardCtrl.getCommittedFilters();
  if (f.owner === '__unassigned__') return '待认领任务清单';
  if (f.owner) return `@${f.owner} 提醒清单`;
  return '跨周行动项清单';
}

// R04 & R16: 工具栏、aria-pressed、导出链接与加载/过期状态严格同步
function syncBoardToolbarControls() {
  const pending = boardCtrl.getPendingFilters();
  const committed = boardCtrl.getCommittedFilters();
  const viewMode = boardCtrl.getViewMode();
  const loading = boardCtrl.isLoading();
  const stale = boardCtrl.isStale();

  el.boardViewKanbanBtn.classList.toggle('active', viewMode === 'kanban');
  el.boardViewKanbanBtn.setAttribute('aria-pressed', String(viewMode === 'kanban'));
  el.boardViewListBtn.classList.toggle('active', viewMode === 'list');
  el.boardViewListBtn.setAttribute('aria-pressed', String(viewMode === 'list'));

  document.querySelectorAll('.js-board-prio').forEach((btn) => {
    const isAct = (btn.dataset.prio || '') === pending.priority;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-pressed', String(isAct));
  });

  el.boardOpenOnly.checked = pending.progress === 'open';
  el.boardIncludePending.checked = pending.includePending;
  el.boardResetFiltersBtn.hidden = !hasActiveBoardFilters(pending);

  if (el.boardSyncBadge) {
    el.boardSyncBadge.hidden = !loading && !stale;
    el.boardSyncBadge.textContent = loading ? '同步筛选中...' : '筛选未同步（显示上次结果）';
  }
  if (el.boardTasksPanel) {
    el.boardTasksPanel.classList.toggle('is-board-stale', loading || stale);
    el.boardTasksPanel.setAttribute('aria-busy', String(loading));
  }

  // R04: CSV 链接与复制按钮严格绑定已提交的 committed 快照，加载/过期期间暂停导出避免口径错位
  const csvParams = buildBoardQueryParams(committed);
  csvParams.set('format', 'csv');
  el.boardDownloadCsvLink.href = `/api/board/export?${csvParams.toString()}`;
  el.boardCopyMdBtn.disabled = loading || stale;
  el.boardDownloadCsvLink.setAttribute('aria-disabled', String(loading || stale));

  if (committed.owner === '__unassigned__') {
    el.boardActiveOwnerHint.textContent = '当前筛选：待认领任务（再次点击卡片可取消）';
    el.boardCopyMdBtn.textContent = '复制待认领提醒清单';
  } else if (committed.owner) {
    el.boardActiveOwnerHint.textContent = `当前筛选：@${committed.owner}（再次点击卡片可取消）`;
    el.boardCopyMdBtn.textContent = `复制 @${committed.owner} 提醒清单`;
  } else {
    el.boardActiveOwnerHint.textContent = '当前查看：全部成员';
    el.boardCopyMdBtn.textContent = '复制当前提醒清单';
  }
}

el.boardDownloadCsvLink.addEventListener('click', (e) => {
  if (boardCtrl.isLoading() || boardCtrl.isStale()) {
    e.preventDefault();
    showToast('筛选结果正在同步，请稍候再导出');
  }
});

// R15: 跨视图溯源包含完整异常捕获、重试提示与导航意图版本守卫
async function openRunInWorkbenchAndHighlight(runId, evidence, runTitle) {
  if (!runId) return;
  const navSeq = boardCtrl.beginNav();
  try {
    if (!currentRun || currentRun.id !== runId) {
      const ok = await confirmLeaveUnsaved(
        `跳转到会议「${runTitle || runId}」${evidence ? '溯源原句' : '查看详情'}`
      );
      if (!ok || !boardCtrl.isNavCurrent(navSeq)) return;

      const token = asyncGuard.beginHistoryLoad();
      const resp = await fetch(`/api/runs/${encodeURIComponent(runId)}`);
      if (!boardCtrl.isNavCurrent(navSeq) || !asyncGuard.canApplyHistoryLoad(token)) return;
      if (!resp.ok) {
        throw new Error(`无法加载该来源会议记录（HTTP ${resp.status}）`);
      }
      const record = await resp.json();
      if (!boardCtrl.isNavCurrent(navSeq) || !asyncGuard.canApplyHistoryLoad(token)) return;
      renderRunResult(record);
      loadHistory();
    }
    if (!boardCtrl.isNavCurrent(navSeq)) return;
    switchTab('workbench', { cancelPendingNav: false });
    if (evidence && currentRun) {
      renderSourceWithHighlight(currentRun.rawText, [evidence], { focusCycleKey: `board:${runId}:${evidence}` });
      showToast('已跳转到原会议纪要并高亮对应原句');
    } else {
      showToast('已跳转到来源会议纪要');
    }
  } catch (err) {
    if (!boardCtrl.isNavCurrent(navSeq)) return;
    el.boardError.textContent = `溯源跳转失败：${err.message}，请稍后重试`;
    el.boardError.hidden = false;
    showToast(`溯源跳转失败：${err.message}`);
  }
}

// R16: 仅在当前可见的看板区域查找目标焦点节点，避免命中隐藏视图中的同名 data-focus-key
function findVisibleBoardControlByKey(focusKey) {
  if (!focusKey) return null;
  const selector = `[data-focus-key="${CSS.escape(focusKey)}"]`;
  const activeTaskView = boardCtrl.getViewMode() === 'kanban' ? el.boardKanbanView : el.boardListView;
  const scopes = [activeTaskView, el.boardWorkloadGrid, el.boardTasksPanel].filter(Boolean);
  for (const scope of scopes) {
    if (scope.hidden) continue;
    const hit = scope.querySelector(selector);
    if (hit && !hit.disabled && !hit.closest('[hidden]')) {
      return hit;
    }
  }
  return null;
}

// R05: 统一 <dialog id="claimDialog"> 替代 window.prompt，支持候选成员点选、自定义输入、Enter/Esc 与会话隔离
function closeClaimDialog({ restoreFocus = true, invalidateSession = true } = {}) {
  const ctx = activeClaimContext;
  activeClaimContext = null;
  if (invalidateSession) {
    boardCtrl.cancelClaimSession();
  }
  if (el.claimDialog?.open) {
    el.claimDialog.close();
  }
  if (restoreFocus && ctx) {
    const restored = findVisibleBoardControlByKey(ctx.focusKey);
    if (restored) {
      restored.focus();
    } else if (ctx.triggerEl && document.contains(ctx.triggerEl) && !ctx.triggerEl.closest('[hidden]') && !ctx.triggerEl.disabled) {
      ctx.triggerEl.focus();
    }
  }
}

function openClaimDialog({ runId, taskId, taskTitle, knownMemberNames, triggerEl }) {
  if (!el.claimDialog || typeof el.claimDialog.showModal !== 'function') return;
  if (boardCtrl.isTaskLocked(runId, taskId)) return;

  const sessionSeq = boardCtrl.beginClaimSession();
  activeClaimContext = {
    sessionSeq,
    runId,
    taskId,
    taskTitle,
    triggerEl,
    focusKey: triggerEl?.dataset?.focusKey || `claim:${runId}:${taskId}`
  };

  el.claimDialogTaskTitle.textContent = `任务：${taskTitle}`;
  el.claimDialogInput.value = '';
  el.claimDialogError.hidden = true;
  el.claimDialogSubmitBtn.disabled = false;
  el.claimDialogSubmitBtn.textContent = '确认指派';

  if (knownMemberNames.length > 0) {
    el.claimDialogChipsWrap.hidden = false;
    el.claimDialogChips.innerHTML = knownMemberNames
      .map(
        (name) =>
          `<button type="button" class="decision-chip js-claim-chip" data-name="${escapeHtml(name)}">${escapeHtml(name)}</button>`
      )
      .join('');
    el.claimDialogChips.querySelectorAll('.js-claim-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        el.claimDialogInput.value = chip.dataset.name || '';
        el.claimDialogError.hidden = true;
        el.claimDialogChips.querySelectorAll('.js-claim-chip').forEach((c) => {
          c.classList.toggle('chip-active', c === chip);
        });
      });
    });
  } else {
    el.claimDialogChipsWrap.hidden = true;
    el.claimDialogChips.innerHTML = '';
  }

  el.claimDialog.showModal();
  el.claimDialogInput.focus();
}

el.claimDialogCancelBtn?.addEventListener('click', () => closeClaimDialog({ restoreFocus: true }));
el.claimDialog?.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeClaimDialog({ restoreFocus: true });
});

el.claimDialogForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeClaimContext) return;
  const name = el.claimDialogInput.value.trim();
  if (!name) {
    el.claimDialogError.textContent = '请先点选课题组成员或输入负责人姓名。';
    el.claimDialogError.hidden = false;
    el.claimDialogInput.focus();
    return;
  }
  if (RESERVED_OWNER_INPUTS.has(name)) {
    el.claimDialogError.textContent = `负责人姓名不能使用系统保留标识「${name}」。`;
    el.claimDialogError.hidden = false;
    el.claimDialogInput.focus();
    return;
  }

  const { runId, taskId, sessionSeq } = activeClaimContext;
  el.claimDialogSubmitBtn.disabled = true;
  el.claimDialogSubmitBtn.textContent = '指派中...';
  el.claimDialogError.hidden = true;

  const result = await updateBoardTask(runId, taskId, { owner: name });
  // R05: 若用户在等待期间已取消并打开了其他任务的弹窗，绝不关闭新弹窗或写入旧错误
  if (!boardCtrl.isClaimSessionCurrent(sessionSeq)) {
    return;
  }
  if (result.ok) {
    closeClaimDialog({ restoreFocus: false, invalidateSession: false });
  } else {
    el.claimDialogError.textContent = result.error || '指派失败，请重试';
    el.claimDialogError.hidden = false;
    el.claimDialogSubmitBtn.disabled = false;
    el.claimDialogSubmitBtn.textContent = '确认指派';
  }
});

// R02/R03/R09: 复合键去重锁 + 分离写入与刷新错误 + 安全原地合并工作台任务
async function updateBoardTask(runId, taskId, payload) {
  if (!boardCtrl.tryLockTask(runId, taskId)) {
    return { ok: false, error: '该任务正在保存中，请勿重复操作' };
  }
  el.boardError.hidden = true;
  if (latestBoardData) {
    renderBoard(latestBoardData, { preserveFocus: true, skipReconcile: true });
  }

  let savedData = null;
  try {
    const res = await fetch(
      `/api/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    );
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || '更新任务状态失败');
    }
    savedData = data;
  } catch (err) {
    boardCtrl.unlockTask(runId, taskId);
    if (latestBoardData) {
      renderBoard(latestBoardData, { preserveFocus: true, skipReconcile: true });
    }
    el.boardError.textContent = `操作失败：${err.message}`;
    el.boardError.hidden = false;
    showToast(`操作失败：${err.message}`);
    return { ok: false, error: err.message };
  }

  // R01/R03: 写入成功后使用完整最新 run 同步工作台（若无脏编辑），避免多窗口同会议改不同任务导致版本错推
  if (currentRun && currentRun.id === runId && !hasUnsavedChanges && (savedData?.run || savedData?.task)) {
    currentRun = mergeBoardTaskIntoRun(currentRun, savedData.task, savedData.updatedAt, {
      previousUpdatedAt: savedData.previousUpdatedAt || null,
      fullRun: savedData.run || null
    });
    renderTaskRows(currentRun.tasks || [], currentRun.rawText);
  }

  if (payload.progress === 'done') {
    showToast('✅ 任务已标记为闭环完成');
    announceBoardStatus('任务已标记为闭环完成');
  } else if (payload.progress === 'in_progress') {
    showToast('⚡ 任务已移至「进行中」');
    announceBoardStatus('任务已移至进行中');
  } else if (payload.progress === 'todo') {
    showToast('📌 任务已移回「待办」');
    announceBoardStatus('任务已移回待办');
  } else if (payload.owner) {
    showToast(`已指派给 @${payload.owner}`);
    announceBoardStatus(`任务已指派给 ${payload.owner}`);
  }

  boardCtrl.unlockTask(runId, taskId);
  // R09: 明确区分 ok / superseded / error，仅当当前有效请求失败时提示刷新异常
  const refreshStatus = await loadBoard();
  if (refreshStatus === 'error') {
    el.boardError.textContent = '⚠️ 变更已保存成功，但看板刷新失败，请点击右上角「刷新」同步最新视图。';
    el.boardError.hidden = false;
  }
  return { ok: true, data: savedData };
}

function renderBoardOwnerControl(task, knownMemberNames, locked) {
  const isDraft = task.isDraft || task.runStatus !== 'completed';
  if (task.owner) {
    return `<span class="readonly-pill pill-owner">@${escapeHtml(task.owner)}</span>`;
  }
  if (isDraft) {
    return `<span class="readonly-pill pill-muted">待拍板归属</span>`;
  }
  const focusKey = `claim:${task.runId}:${task.taskId}`;
  return `
    <button
      type="button"
      class="board-claim-btn js-board-claim-open"
      data-focus-key="${escapeHtml(focusKey)}"
      data-run-id="${escapeHtml(task.runId)}"
      data-task-id="${escapeHtml(task.taskId)}"
      data-task-title="${escapeHtml(task.title)}"
      ${locked ? 'disabled' : ''}
    >待认领 · 点此指派</button>
  `;
}

function renderBoardOriginButton(task) {
  const hasEvidence = Boolean(task.evidence && task.evidence.trim());
  const label = hasEvidence ? '溯源原句 ↗' : '查看来源会议 ↗';
  const titleAttr = hasEvidence ? '跳转到原会议并高亮原句' : '人工新增任务未绑定原句，点击查看所属会议';
  return `<button type="button" class="locate-btn js-board-locate" data-focus-key="locate:${escapeHtml(task.runId)}:${escapeHtml(task.taskId)}" data-run-id="${escapeHtml(task.runId)}" data-run-title="${escapeHtml(task.runTitle)}" data-ev="${escapeHtml(task.evidence || '')}" title="${titleAttr}">${label}</button>`;
}

function renderBoardProgressButtons(task, locked) {
  const isDraft = task.isDraft || task.runStatus !== 'completed';
  if (isDraft) {
    return `
      <button type="button" class="btn btn-sm btn-accent js-board-locate" data-focus-key="draft:${escapeHtml(task.runId)}:${escapeHtml(task.taskId)}" data-run-id="${escapeHtml(task.runId)}" data-run-title="${escapeHtml(task.runTitle)}" data-ev="${escapeHtml(task.evidence || '')}">去工作台拍板 ↗</button>
    `;
  }
  const attrs = `data-run-id="${escapeHtml(task.runId)}" data-task-id="${escapeHtml(task.taskId)}" ${locked ? 'disabled' : ''}`;
  const fkBase = `prog:${escapeHtml(task.runId)}:${escapeHtml(task.taskId)}`;
  if (task.progress === 'done') {
    return `<button type="button" class="btn btn-sm btn-ghost js-board-prog" data-focus-key="${fkBase}:todo" ${attrs} data-progress="todo">↺ 重新打开</button>`;
  }
  if (task.progress === 'in_progress') {
    return `
      <button type="button" class="btn btn-sm btn-primary js-board-prog" data-focus-key="${fkBase}:done" ${attrs} data-progress="done">✓ 标记完成</button>
      <button type="button" class="btn btn-sm btn-ghost js-board-prog" data-focus-key="${fkBase}:todo" ${attrs} data-progress="todo">退回待办</button>
    `;
  }
  return `
    <button type="button" class="btn btn-sm btn-ghost js-board-prog" data-focus-key="${fkBase}:in_progress" ${attrs} data-progress="in_progress">开始处理</button>
    <button type="button" class="btn btn-sm btn-primary js-board-prog" data-focus-key="${fkBase}:done" ${attrs} data-progress="done">✓ 标记完成</button>
  `;
}

function renderBoardCard(task, knownMemberNames) {
  const isDone = task.progress === 'done';
  const isDraft = task.isDraft || task.runStatus !== 'completed';
  const locked = boardCtrl.isTaskLocked(task.runId, task.taskId);
  const dueText = task.dueDate
    ? task.dueDate
    : task.noDueDateConfirmed
      ? '暂不设截止日'
      : '未设截止日';
  const dateTag = formatShortDate(task.runCreatedAt);

  return `
    <article
      class="board-card ${isDone ? 'is-done' : ''} ${isDraft ? 'is-draft' : ''} ${locked ? 'is-updating' : ''}"
      data-card-key="${escapeHtml(task.runId)}::${escapeHtml(task.taskId)}"
      aria-busy="${locked ? 'true' : 'false'}"
    >
      <div class="board-card-top">
        <span class="prio-badge prio-${escapeHtml(task.priority)}">${escapeHtml(task.priority)}</span>
        ${renderBoardOwnerControl(task, knownMemberNames, locked)}
        <span class="readonly-pill ${task.dueDate ? '' : 'pill-muted'}">${escapeHtml(dueText)}</span>
        ${isDraft ? '<span class="tag tag-needs_review">待拍板草稿</span>' : ''}
      </div>
      <div class="board-card-title">${escapeHtml(task.title)}</div>
      <div class="board-card-origin">
        <span>📅 ${escapeHtml(task.runTitle)}${dateTag ? ` · ${dateTag}` : ''}</span>
        ${renderBoardOriginButton(task)}
      </div>
      <div class="board-card-actions">
        <div class="board-card-btn-group">
          ${renderBoardProgressButtons(task, locked)}
        </div>
      </div>
    </article>
  `;
}

function bindBoardItemEvents(rootEl, knownMemberNames) {
  rootEl.querySelectorAll('.js-board-prog').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateBoardTask(btn.dataset.runId, btn.dataset.taskId, { progress: btn.dataset.progress });
    });
  });

  rootEl.querySelectorAll('.js-board-claim-open').forEach((btn) => {
    btn.addEventListener('click', () => {
      openClaimDialog({
        runId: btn.dataset.runId,
        taskId: btn.dataset.taskId,
        taskTitle: btn.dataset.taskTitle || '',
        knownMemberNames,
        triggerEl: btn
      });
    });
  });

  rootEl.querySelectorAll('.js-board-locate').forEach((btn) => {
    btn.addEventListener('click', () => {
      openRunInWorkbenchAndHighlight(btn.dataset.runId, btn.dataset.ev, btn.dataset.runTitle);
    });
  });
}

function renderBoard(board, { preserveFocus = true, skipReconcile = false } = {}) {
  // R13: 若当前选中的会议或成员已不存在（被删除或关闭草稿预览），自动清空并重新拉取
  if (!skipReconcile && boardCtrl.reconcileAgainstBoard(board)) {
    loadBoard();
    return;
  }

  // R16: 记录重绘前的稳定焦点标识，渲染完成后平滑恢复焦点
  const activeEl = preserveFocus ? document.activeElement : null;
  const activeFocusKey = activeEl?.dataset?.focusKey || '';

  latestBoardData = board;
  const s = board.summary || {};
  const committed = boardCtrl.getCommittedFilters();
  const viewMode = boardCtrl.getViewMode();

  if (s.openCount > 0) {
    el.boardNavBadge.textContent = String(s.openCount);
    el.boardNavBadge.hidden = false;
  } else {
    el.boardNavBadge.hidden = true;
  }

  if (s.pendingReviewRunCount > 0) {
    el.boardPendingText.textContent = `另有 ${s.pendingReviewRunCount} 场例会尚在「待拍板」状态（含 ${s.pendingReviewTaskCount} 项任务），完成拍板后将自动进入正式跨周看板。`;
    el.boardPendingNotice.hidden = false;
  } else {
    el.boardPendingNotice.hidden = true;
  }

  const pct = `${Math.round((s.completionRate || 0) * 100)}%`;
  const meetingScopeText =
    s.draftMeetingCount > 0
      ? `已归档 ${s.archivedMeetingCount || 0} 场 + 草稿预览 ${s.draftMeetingCount} 场`
      : `跨 ${s.archivedMeetingCount ?? s.meetingCount ?? 0} 场已归档例会`;

  el.boardKpiGrid.innerHTML = `
    <div class="metric-card">
      <div class="metric-label">待闭环行动项${s.draftMeetingCount > 0 ? '（含草稿预览）' : ''}</div>
      <div class="metric-value">${s.openCount || 0}</div>
      <div class="metric-sub">待办 ${s.todoCount || 0} ｜ 进行中 ${s.inProgressCount || 0}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">未闭环 P0 紧急</div>
      <div class="metric-value" style="color:${(s.p0OpenCount || 0) > 0 ? 'var(--danger)' : 'var(--primary-dark)'};">${s.p0OpenCount || 0}</div>
      <div class="metric-sub">${meetingScopeText}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">待认领任务</div>
      <div class="metric-value" style="color:${(s.unassignedOpenCount || 0) > 0 ? '#b45309' : 'var(--primary-dark)'};">${s.unassignedOpenCount || 0}</div>
      <div class="metric-sub">可在卡片上点击一键指派</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">已闭环完成率</div>
      <div class="metric-value">${pct}</div>
      <div class="metric-sub">已完成 ${s.doneCount || 0} / 总计 ${s.totalTasks || 0} 项</div>
    </div>
  `;

  // R06 & R16: 使用后端严格互斥分类（p0Open / nonP0InProgress / nonP0Todo / done）渲染负载条并维护 aria-pressed
  const members = board.members || [];
  const allActive = !committed.owner;
  const totalP0Open = s.p0OpenCount || 0;
  const totalDone = s.doneCount || 0;
  const totalNonP0Open = Math.max(0, (s.openCount || 0) - totalP0Open);
  const totalNonP0Prog = members.reduce((sum, m) => sum + (m.nonP0InProgress || 0), 0);
  const totalNonP0Todo = Math.max(0, totalNonP0Open - totalNonP0Prog);

  const memberCardsHtml = [
    `
      <button type="button" class="workload-card ${allActive ? 'active' : ''}" data-owner="" data-focus-key="member:__all__" aria-pressed="${allActive ? 'true' : 'false'}">
        <div class="workload-card-top">
          <span class="workload-name">全部成员</span>
          <span class="load-pill load-light">${s.totalTasks || 0} 项</span>
        </div>
        <div class="workload-bar" title="红:P0待闭环 蓝:非P0进行中 橙:非P0待办 绿:已完成">
          ${s.totalTasks > 0 ? `<span class="wb-seg-p0" style="width:${(totalP0Open / s.totalTasks) * 100}%"></span><span class="wb-seg-progress" style="width:${(totalNonP0Prog / s.totalTasks) * 100}%"></span><span class="wb-seg-open" style="width:${(totalNonP0Todo / s.totalTasks) * 100}%"></span><span class="wb-seg-done" style="width:${(totalDone / s.totalTasks) * 100}%"></span>` : ''}
        </div>
        <div class="workload-meta">
          <span>待闭环 ${s.openCount || 0}</span>
          <span>已完 ${s.doneCount || 0}</span>
        </div>
      </button>
    `,
    ...members.map((m) => {
      const isActive = committed.owner === m.key;
      const denom = Math.max(1, m.total);
      const p0Pct = ((m.p0Open || 0) / denom) * 100;
      const progPct = ((m.nonP0InProgress || 0) / denom) * 100;
      const todoPct = ((m.nonP0Todo || 0) / denom) * 100;
      const donePct = ((m.done || 0) / denom) * 100;
      return `
        <button type="button" class="workload-card ${isActive ? 'active' : ''}" data-owner="${escapeHtml(m.key)}" data-focus-key="member:${escapeHtml(m.key)}" aria-pressed="${isActive ? 'true' : 'false'}">
          <div class="workload-card-top">
            <span class="workload-name">${m.isUnassigned ? '🟡 待认领' : escapeHtml(m.name)}</span>
            <span class="load-pill load-${escapeHtml(m.loadLevel)}">${escapeHtml(BOARD_LOAD_LABELS[m.loadLevel] || m.loadLevel)}</span>
          </div>
          <div class="workload-bar" title="红:P0待闭环(${m.p0Open || 0}) 蓝:非P0进行中(${m.nonP0InProgress || 0}) 橙:非P0待办(${m.nonP0Todo || 0}) 绿:已完成(${m.done || 0})">
            ${p0Pct > 0 ? `<span class="wb-seg-p0" style="width:${p0Pct}%"></span>` : ''}
            ${progPct > 0 ? `<span class="wb-seg-progress" style="width:${progPct}%"></span>` : ''}
            ${todoPct > 0 ? `<span class="wb-seg-open" style="width:${todoPct}%"></span>` : ''}
            ${donePct > 0 ? `<span class="wb-seg-done" style="width:${donePct}%"></span>` : ''}
          </div>
          <div class="workload-meta">
            <span>待闭环 ${m.open}${m.p0Open > 0 ? ` (P0:${m.p0Open})` : ''}</span>
            <span>已完 ${m.done}/${m.total}</span>
          </div>
        </button>
      `;
    })
  ].join('');
  el.boardWorkloadGrid.innerHTML = memberCardsHtml;

  el.boardWorkloadGrid.querySelectorAll('.workload-card').forEach((card) => {
    card.addEventListener('click', () => {
      const targetOwner = card.dataset.owner || '';
      const curOwner = boardCtrl.getPendingFilters().owner;
      boardCtrl.updateFilter({ owner: curOwner === targetOwner ? '' : targetOwner });
      syncBoardToolbarControls();
      loadBoard();
    });
  });

  const prevMeetingVal = boardCtrl.getPendingFilters().runId;
  const allMeetingLabel =
    s.draftMeetingCount > 0
      ? `全部例会（已归档 ${s.archivedMeetingCount || 0} + 草稿 ${s.draftMeetingCount}）`
      : `全部已归档例会（${(board.meetings || []).length} 场）`;

  el.boardMeetingFilter.innerHTML = [
    `<option value="">${allMeetingLabel}</option>`,
    ...(board.meetings || []).map(
      (mt) =>
        `<option value="${escapeHtml(mt.id)}" ${prevMeetingVal === mt.id ? 'selected' : ''}>${mt.isDraft ? '[草稿] ' : ''}${escapeHtml(mt.title)}（未闭环 ${mt.openCount}/${mt.taskCount}）</option>`
    )
  ].join('');

  syncBoardToolbarControls();

  const tasks = board.tasks || [];
  const knownMemberNames = members.filter((m) => !m.isUnassigned).map((m) => m.name);

  if (tasks.length === 0) {
    el.boardKanbanView.hidden = true;
    el.boardListView.hidden = true;
    el.boardEmptyState.hidden = false;
    if (hasActiveBoardFilters(committed)) {
      el.boardEmptyTitle.textContent = '当前筛选条件下没有匹配的任务';
      el.boardEmptyDesc.textContent = '可以点击「重置筛选」或切换其他成员卡片查看全部跨周行动项。';
      el.boardEmptyActionBtn.textContent = '重置筛选条件';
      el.boardEmptyActionBtn.dataset.mode = 'reset';
    } else {
      el.boardEmptyTitle.textContent = '暂无已归档的跨周任务';
      el.boardEmptyDesc.textContent =
        '在核验工作台运行例会纪要并完成一键拍板后，所有行动项将自动汇总到此处，方便跨周追踪成员负载与闭环进度。';
      el.boardEmptyActionBtn.textContent = '前往核验工作台';
      el.boardEmptyActionBtn.dataset.mode = 'workbench';
    }
  } else {
    el.boardEmptyState.hidden = true;

    if (viewMode === 'kanban') {
      el.boardKanbanView.hidden = false;
      el.boardListView.hidden = true;

      const todoItems = tasks.filter((t) => t.progress === 'todo');
      const progItems = tasks.filter((t) => t.progress === 'in_progress');
      const doneItems = tasks.filter((t) => t.progress === 'done');

      el.kanbanCountTodo.textContent = String(todoItems.length);
      el.kanbanCountProgress.textContent = String(progItems.length);
      el.kanbanCountDone.textContent = String(doneItems.length);

      el.kanbanColTodo.innerHTML =
        todoItems.length > 0
          ? todoItems.map((t) => renderBoardCard(t, knownMemberNames)).join('')
          : '<div class="empty-hint">暂无待办任务</div>';
      el.kanbanColProgress.innerHTML =
        progItems.length > 0
          ? progItems.map((t) => renderBoardCard(t, knownMemberNames)).join('')
          : '<div class="empty-hint">暂无进行中任务</div>';
      el.kanbanColDone.innerHTML =
        doneItems.length > 0
          ? doneItems.map((t) => renderBoardCard(t, knownMemberNames)).join('')
          : '<div class="empty-hint">暂无已闭环任务</div>';

      bindBoardItemEvents(el.boardKanbanView, knownMemberNames);
    } else {
      el.boardKanbanView.hidden = true;
      el.boardListView.hidden = false;

      // R17: 紧凑列表显式展示进度徽章列，并用 is-updating / aria-busy 锁住正在提交的行
      el.boardListBody.innerHTML = tasks
        .map((t) => {
          const isDone = t.progress === 'done';
          const isDraft = t.isDraft || t.runStatus !== 'completed';
          const locked = boardCtrl.isTaskLocked(t.runId, t.taskId);
          const dueText = t.dueDate
            ? t.dueDate
            : t.noDueDateConfirmed
              ? '暂不设截止日'
              : '未设截止日';
          const progLabel = BOARD_PROGRESS_LABELS[t.progress] || t.progress;
          const progCls = BOARD_PROGRESS_TAG_CLASS[t.progress] || 'tag-needs_owner';
          return `
            <tr class="${isDone ? 'is-done' : ''} ${locked ? 'is-updating' : ''}" aria-busy="${locked ? 'true' : 'false'}">
              <td><span class="prio-badge prio-${escapeHtml(t.priority)}">${escapeHtml(t.priority)}</span></td>
              <td><span class="tag ${progCls}">${escapeHtml(progLabel)}</span></td>
              <td>
                <div class="board-list-title readonly-title">${escapeHtml(t.title)}</div>
                ${isDraft ? '<span class="tag tag-needs_review" style="margin-top:4px;">待拍板草稿</span>' : ''}
              </td>
              <td>${renderBoardOwnerControl(t, knownMemberNames, locked)}</td>
              <td><span class="readonly-pill ${t.dueDate ? '' : 'pill-muted'}">${escapeHtml(dueText)}</span></td>
              <td>
                <div style="font-size:12px;">${escapeHtml(t.runTitle)}</div>
                ${renderBoardOriginButton(t)}
              </td>
              <td>
                <div class="board-card-btn-group">${renderBoardProgressButtons(t, locked)}</div>
              </td>
            </tr>
          `;
        })
        .join('');

      bindBoardItemEvents(el.boardListView, knownMemberNames);
    }
  }

  // R16: 仅在当前可见区域恢复键盘焦点，绝不命中隐藏视图中的旧 DOM 节点
  if (activeFocusKey) {
    const exact = findVisibleBoardControlByKey(activeFocusKey);
    if (exact) {
      exact.focus();
    } else if (activeFocusKey.startsWith('prog:') || activeFocusKey.startsWith('claim:')) {
      const visibleScope = viewMode === 'kanban' ? el.boardKanbanView : el.boardListView;
      const nextBtn = visibleScope?.querySelector('.js-board-prog:not(:disabled), .js-board-claim-open:not(:disabled)');
      nextBtn?.focus();
    }
  }
}

async function loadBoard() {
  const token = boardCtrl.beginLoad();
  syncBoardToolbarControls();
  el.boardError.hidden = true;
  try {
    const params = buildBoardQueryParams(token.filtersSnapshot);
    const res = await fetch(`/api/board?${params.toString()}`);
    if (!res.ok) {
      let msg = `看板数据加载失败（HTTP ${res.status}）`;
      try {
        const errBody = await res.json();
        if (errBody?.message) msg = errBody.message;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const data = await res.json();
    if (!boardCtrl.commitLoad(token)) return 'superseded';
    renderBoard(data);
    return 'ok';
  } catch (err) {
    if (!boardCtrl.failLoad(token)) return 'superseded';
    syncBoardToolbarControls();
    el.boardError.textContent = err.message;
    el.boardError.hidden = false;
    return 'error';
  }
}

el.boardViewKanbanBtn.addEventListener('click', () => {
  boardCtrl.setViewMode('kanban');
  if (latestBoardData) renderBoard(latestBoardData, { preserveFocus: false, skipReconcile: true });
  else syncBoardToolbarControls();
});

el.boardViewListBtn.addEventListener('click', () => {
  boardCtrl.setViewMode('list');
  if (latestBoardData) renderBoard(latestBoardData, { preserveFocus: false, skipReconcile: true });
  else syncBoardToolbarControls();
});

document.querySelectorAll('.js-board-prio').forEach((btn) => {
  btn.addEventListener('click', () => {
    boardCtrl.updateFilter({ priority: btn.dataset.prio || '' });
    syncBoardToolbarControls();
    loadBoard();
  });
});

el.boardMeetingFilter.addEventListener('change', () => {
  boardCtrl.updateFilter({ runId: el.boardMeetingFilter.value || '' });
  syncBoardToolbarControls();
  loadBoard();
});

el.boardSearchInput.addEventListener('input', () => {
  boardCtrl.updateFilter({ q: el.boardSearchInput.value.trim() });
  syncBoardToolbarControls();
  if (boardSearchTimer) clearTimeout(boardSearchTimer);
  boardSearchTimer = setTimeout(() => {
    loadBoard();
  }, 220);
});

el.boardOpenOnly.addEventListener('change', () => {
  boardCtrl.updateFilter({ progress: el.boardOpenOnly.checked ? 'open' : '' });
  syncBoardToolbarControls();
  loadBoard();
});

el.boardIncludePending.addEventListener('change', () => {
  boardCtrl.updateFilter({ includePending: el.boardIncludePending.checked });
  syncBoardToolbarControls();
  loadBoard();
});

function resetBoardFilters() {
  boardCtrl.resetFilters();
  el.boardSearchInput.value = '';
  el.boardMeetingFilter.value = '';
  el.boardOpenOnly.checked = false;
  syncBoardToolbarControls();
  loadBoard();
}

el.boardResetFiltersBtn.addEventListener('click', resetBoardFilters);
el.boardRefreshBtn.addEventListener('click', loadBoard);
el.boardGoWorkbenchBtn.addEventListener('click', () => switchTab('workbench'));

el.boardEmptyActionBtn.addEventListener('click', () => {
  if (el.boardEmptyActionBtn.dataset.mode === 'reset') {
    resetBoardFilters();
  } else {
    switchTab('workbench');
  }
});

// R14: 复制提醒清单冻结筛选与标签快照并受序号保护，防止快速切换后旧结果污染剪贴板
el.boardCopyMdBtn.addEventListener('click', async () => {
  if (boardCtrl.isLoading() || boardCtrl.isStale()) {
    showToast('筛选结果正在同步，请稍候再复制');
    return;
  }
  const committed = boardCtrl.getCommittedFilters();
  const label = getBoardCopyLabel(committed);
  const copyToken = boardCtrl.beginCopy(label);
  try {
    const params = buildBoardQueryParams(copyToken.filtersSnapshot);
    params.set('format', 'md');
    const res = await fetch(`/api/board/export?${params.toString()}`);
    if (!boardCtrl.isCopyCurrent(copyToken)) return;
    if (!res.ok) {
      throw new Error(`导出失败（HTTP ${res.status}）`);
    }
    const md = await res.text();
    if (!boardCtrl.isCopyCurrent(copyToken)) return;
    if (!md.trim()) throw new Error('导出的提醒清单为空');
    await navigator.clipboard.writeText(md);
    if (!boardCtrl.isCopyCurrent(copyToken)) return;
    const draftHint = copyToken.filtersSnapshot.includePending ? '（含待拍板草稿标注）' : '';
    showToast(`已复制${copyToken.label}${draftHint}到剪贴板`);
  } catch (err) {
    if (!boardCtrl.isCopyCurrent(copyToken)) return;
    el.boardError.textContent = `复制失败：${err.message}`;
    el.boardError.hidden = false;
    showToast(`复制失败：${err.message}`);
  }
});

el.confirmBtn.addEventListener('click', () => {
  performSaveConfirmation();
});

el.historyFilter.addEventListener('change', loadHistory);
el.refreshHistoryBtn.addEventListener('click', loadHistory);

renderPresets();
loadHealth();
loadHistory();
loadBoard();
loadPromptsCatalog();
