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
  applyAllAiProposals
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
  toast: document.getElementById('toast')
};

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

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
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
        reviewerNote: el.reviewerNote.value.trim()
      })
    });
    const updated = await res.json();

    // CR02: 过期或已切换/已新编辑的响应不得覆盖状态、不得清除脏状态，也不得放行“保存并继续”
    if (!asyncGuard.canApplySaveResult(saveToken)) {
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

el.confirmBtn.addEventListener('click', () => {
  performSaveConfirmation();
});

el.historyFilter.addEventListener('change', loadHistory);
el.refreshHistoryBtn.addEventListener('click', loadHistory);

renderPresets();
loadHealth();
loadHistory();
loadPromptsCatalog();
