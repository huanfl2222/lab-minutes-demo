const PRESETS = [
  {
    name: '1. 正常输入',
    desc: '分工与日期均明确',
    title: '第 11 周课题组例会（正常输入）',
    rawText: '小王负责在本周五前完成系统原型设计。小李负责下周一前整理用户访谈记录。陈同学周三前提交接口测试报告。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    name: '2. 信息缺失（核心验收）',
    desc: 'PPT 经典例：防张冠李戴',
    title: '第 12 周课题组例会（信息缺失验收）',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    name: '3. 日期冲突裁决',
    desc: '验证未裁决日期冲突不标完成',
    title: '原型排期会（日期冲突）',
    rawText: '小王负责周五前交原型。原型截止时间改为周一。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    name: '4. 双重信息矛盾',
    desc: '负责人与日期双重冲突',
    title: '开题筹备会（双重冲突）',
    rawText: '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    name: '5. 字段改名拦截',
    desc: '拦截 assignee 并自动修正',
    title: '异常格式拦截测试（字段改名）',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: true, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    name: '6. 漏项串用证据拦截',
    desc: '拦截节点二漏项并串用全文',
    title: '上下游任务对齐校验测试',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: true, silentConflictPickOnce: false, timeoutMode: 'none' }
  },
  {
    name: '7. 服务超时重试恢复',
    desc: '全局 1 次重试后恢复',
    title: '服务超时重试恢复测试',
    rawText: '小王负责在2026/12/25前提交报告。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'once' }
  },
  {
    name: '8. 持续超时回退人工',
    desc: '达重试上限停止调用转人工',
    title: '服务持续超时回退测试',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    simulate: { invalidFormatOnce: false, misassignOwnerOnce: false, dropTaskAndStitchOnce: false, silentConflictPickOnce: false, timeoutMode: 'always' }
  }
];

const STATUS_LABELS = {
  completed: '已核验完成',
  needs_review: '待人工确认',
  manual_fallback: '异常回退人工',
  no_tasks: '未发现待办',
  verified: '已核验',
  needs_owner: '缺负责人',
  conflict: '信息矛盾',
  manual_confirmed: '人工已确认'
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
let hasUnsavedChanges = false;
let toastTimer = null;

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
  emptyResultState: document.getElementById('emptyResultState'),
  resultWorkspace: document.getElementById('resultWorkspace'),
  metricsGrid: document.getElementById('metricsGrid'),
  statusBanner: document.getElementById('statusBanner'),
  highlightAllBtn: document.getElementById('highlightAllBtn'),
  sourceTextDisplay: document.getElementById('sourceTextDisplay'),
  tasksTableBody: document.getElementById('tasksTableBody'),
  addTaskRowBtn: document.getElementById('addTaskRowBtn'),
  reviewerNote: document.getElementById('reviewerNote'),
  confirmBtn: document.getElementById('confirmBtn'),
  confirmWarning: document.getElementById('confirmWarning'),
  confirmFeedback: document.getElementById('confirmFeedback'),
  traceTimeline: document.getElementById('traceTimeline'),
  traceSummaryHint: document.getElementById('traceSummaryHint'),
  promptsCatalog: document.getElementById('promptsCatalog'),
  toast: document.getElementById('toast')
};

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function splitSourceSentences(rawText) {
  const matches = String(rawText || '').match(/[^。！？；\n]+[。！？；]?/g) || [];
  return matches.map((s) => s.trim()).filter(Boolean);
}

function setDirty(dirty) {
  hasUnsavedChanges = Boolean(dirty);
  el.unsavedBadge.hidden = !hasUnsavedChanges;
}

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 3000);
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
  });
});

function renderPresets() {
  el.presetButtons.innerHTML = PRESETS.map(
    (p, idx) => `
      <button type="button" class="preset-btn" data-preset="${idx}">
        <strong>${escapeHtml(p.name)}</strong>
        <span>${escapeHtml(p.desc)}</span>
      </button>
    `
  ).join('');

  el.presetButtons.querySelectorAll('.preset-btn').forEach((btn) => {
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
          <div class="history-item ${active}" data-run-id="${escapeHtml(r.id)}">
            <div class="history-top">
              <span>${escapeHtml(r.title)}</span>
              <span class="tag tag-${escapeHtml(r.status)}">${escapeHtml(STATUS_LABELS[r.status] || r.status)}</span>
            </div>
            <div class="history-bottom">
              <div class="history-meta">
                ${timeStr} · ${escapeHtml(r.model || r.mode)} · ${r.tasks.length} 项
              </div>
              <button type="button" class="btn-danger-icon js-del-run" data-del-id="${escapeHtml(r.id)}" title="删除此条记录">删除</button>
            </div>
          </div>
        `;
      })
      .join('');

    el.historyList.querySelectorAll('.history-item').forEach((item) => {
      item.addEventListener('click', async (e) => {
        if (e.target.closest('.js-del-run')) return;
        const id = item.dataset.runId;
        const resp = await fetch(`/api/runs/${encodeURIComponent(id)}`);
        if (resp.ok) {
          const record = await resp.json();
          renderRunResult(record);
          loadHistory();
        }
      });
    });

    el.historyList.querySelectorAll('.js-del-run').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.delId;
        const resp = await fetch(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (resp.ok) {
          if (currentRun && currentRun.id === id) {
            currentRun = null;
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
 * 仅按带空格分隔符 " / " 拆段高亮，避免把日期如 2026/12/25 误拆
 */
function renderSourceWithHighlight(rawText, evidences = []) {
  const list = Array.isArray(evidences) ? evidences : evidences ? [evidences] : [];
  const segments = list
    .flatMap((ev) => String(ev || '').split(/\s+\/\s+/))
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) {
    el.sourceTextDisplay.textContent = rawText;
    return;
  }

  let html = escapeHtml(rawText);
  const uniqueSegs = [...new Set(segments)].sort((a, b) => b.length - a.length);
  for (const seg of uniqueSegs) {
    const escapedSeg = escapeHtml(seg);
    if (escapedSeg) {
      html = html.replace(escapedSeg, `<mark class="ev-highlight">${escapedSeg}</mark>`);
    }
  }
  el.sourceTextDisplay.innerHTML = html;
}

function renderTaskRows(tasks, rawText) {
  if (!tasks || tasks.length === 0) {
    el.tasksTableBody.innerHTML = `
      <tr class="empty-table-row">
        <td colspan="6" class="empty-hint">暂无待办任务（如原文遗漏或处于人工回退模式，可点击右上角「+ 手动新增任务」补充）</td>
      </tr>
    `;
    return;
  }

  const sourceSentences = splitSourceSentences(rawText);

  el.tasksTableBody.innerHTML = tasks
    .map((t, idx) => {
      const conflictTypes = Array.isArray(t.conflictTypes) ? t.conflictTypes : [];
      const hasOwnerConflict = conflictTypes.includes('owner');
      const hasDueConflict = conflictTypes.includes('dueDate');
      const missingOwnerClass = !t.owner ? 'missing-owner' : '';
      const missingDueClass = hasDueConflict && !t.dueDate && !t.noDueDateConfirmed ? 'missing-owner' : '';
      const statusLabel = STATUS_LABELS[t.status] || t.status;
      const prio = ['P0', 'P1', 'P2'].includes(t.priority) ? t.priority : 'P1';
      const conflictHtml = t.conflictNote
        ? `<div class="conflict-box">⚠️ ${escapeHtml(t.conflictNote)}</div>`
        : '';

      const dueResolveHtml = hasDueConflict
        ? `
          <label class="due-resolve-check">
            <input type="checkbox" class="js-no-due-confirm" ${t.noDueDateConfirmed ? 'checked' : ''} />
            <span>裁决为暂不设截止日</span>
          </label>
        `
        : t.noDueDateConfirmed
          ? `<div class="hint-text" style="margin-top:4px;">已裁决：暂不设截止日</div>`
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
          ${conflictHtml}
        `;

      return `
        <tr
          data-row-idx="${idx}"
          data-task-id="${escapeHtml(t.id)}"
          data-status="${escapeHtml(t.status || 'needs_owner')}"
          data-conflict-note="${escapeHtml(t.conflictNote || '')}"
          data-conflict-types="${escapeHtml(JSON.stringify(conflictTypes))}"
          data-manual-new="${t.isManualNew ? '1' : '0'}"
        >
          <td>
            <select class="cell-input priority-select js-priority">
              <option value="P0" ${prio === 'P0' ? 'selected' : ''}>P0</option>
              <option value="P1" ${prio === 'P1' ? 'selected' : ''}>P1</option>
              <option value="P2" ${prio === 'P2' ? 'selected' : ''}>P2</option>
            </select>
          </td>
          <td>
            <input class="cell-input js-title" type="text" value="${escapeHtml(t.title)}" placeholder="请输入任务描述" />
          </td>
          <td>
            <input
              class="cell-input js-owner ${missingOwnerClass}"
              type="text"
              value="${escapeHtml(t.owner ?? '')}"
              placeholder="${hasOwnerConflict ? '冲突待裁决' : '空（待补充）'}"
            />
          </td>
          <td>
            <input
              class="cell-input js-due ${missingDueClass}"
              type="text"
              value="${escapeHtml(t.dueDate ?? '')}"
              placeholder="${hasDueConflict ? '冲突待裁决' : '未明确'}"
            />
            ${dueResolveHtml}
          </td>
          <td>
            ${evidenceCellHtml}
          </td>
          <td>
            <div class="status-cell">
              <span class="tag tag-${escapeHtml(t.status || 'needs_owner')}">${escapeHtml(statusLabel)}</span>
              <button type="button" class="btn-danger-icon js-remove-row">移除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  el.tasksTableBody.querySelectorAll('.locate-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      renderSourceWithHighlight(rawText, [btn.dataset.ev]);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-evidence-select').forEach((sel) => {
    sel.addEventListener('change', () => {
      const tr = sel.closest('tr');
      const hidden = tr?.querySelector('.js-evidence');
      if (hidden) hidden.value = sel.value;
      renderSourceWithHighlight(rawText, sel.value ? [sel.value] : []);
      setDirty(true);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-title, .js-priority').forEach((input) => {
    input.addEventListener('input', () => setDirty(true));
    input.addEventListener('change', () => setDirty(true));
  });

  el.tasksTableBody.querySelectorAll('.js-owner').forEach((input) => {
    input.addEventListener('input', () => {
      input.classList.toggle('missing-owner', !input.value.trim());
      setDirty(true);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-due').forEach((input) => {
    input.addEventListener('input', () => {
      const tr = input.closest('tr');
      const noDueCheck = tr?.querySelector('.js-no-due-confirm');
      if (input.value.trim() && noDueCheck) {
        noDueCheck.checked = false;
      }
      const types = JSON.parse(tr?.dataset.conflictTypes || '[]');
      const stillNeedsDue = types.includes('dueDate') && !input.value.trim() && !(noDueCheck && noDueCheck.checked);
      input.classList.toggle('missing-owner', stillNeedsDue);
      setDirty(true);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-no-due-confirm').forEach((chk) => {
    chk.addEventListener('change', () => {
      const tr = chk.closest('tr');
      const dueInput = tr?.querySelector('.js-due');
      if (chk.checked && dueInput) {
        dueInput.value = '';
        dueInput.classList.remove('missing-owner');
      } else if (dueInput && !dueInput.value.trim()) {
        dueInput.classList.add('missing-owner');
      }
      setDirty(true);
    });
  });

  el.tasksTableBody.querySelectorAll('.js-remove-row').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.closest('tr')?.remove();
      setDirty(true);
      if (el.tasksTableBody.querySelectorAll('tr[data-task-id]').length === 0) {
        renderTaskRows([], rawText);
      }
    });
  });
}

function renderRunResult(record) {
  currentRun = record;
  setDirty(false);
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
    completed: '✅ 工作流校验通过并已保存',
    no_tasks: 'ℹ️ 未发现待办任务（原文中未识别到具体行动项）',
    needs_review: '⚠️ 存在未明确负责人或未裁决冲突，已保留空值/双方原话，请人工处理并保存',
    manual_fallback: '🛑 触发异常回退机制：已停止继续调用模型，请人工编辑并保存'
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

  el.traceSummaryHint.textContent = `共记录 ${record.trace.length} 个执行步骤 · 引擎：${record.mode} (${record.model || '-'})`;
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

el.highlightAllBtn.addEventListener('click', () => {
  if (!currentRun) return;
  const allEvidences = collectEditedTasks().map((t) => t.evidence).filter(Boolean);
  renderSourceWithHighlight(currentRun.rawText, allEvidences);
});

function guardUnsavedBeforeExport(e) {
  if (!hasUnsavedChanges) return true;
  if (e) e.preventDefault();
  el.confirmWarning.textContent =
    '⚠️ 您在任务表格中有尚未保存的编辑修改！请先点击「人工确认并保存结果」，再导出 Markdown / CSV 清单，避免导出旧版本数据。';
  el.confirmWarning.hidden = false;
  showToast('请先保存当前编辑后再导出');
  return false;
}

el.downloadMdLink.addEventListener('click', (e) => guardUnsavedBeforeExport(e));
el.downloadCsvLink.addEventListener('click', (e) => guardUnsavedBeforeExport(e));

el.copyMdBtn.addEventListener('click', async (e) => {
  if (!currentRun) return;
  if (!guardUnsavedBeforeExport(e)) return;
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(currentRun.id)}/export?format=md`);
    const md = await res.text();
    await navigator.clipboard.writeText(md);
    showToast('已复制 Markdown 任务清单到剪贴板');
  } catch {
    showToast('复制失败，请点击「下载 .md」获取');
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

  const engine = el.engineSelect.value;
  el.submitBtn.disabled = true;
  el.submitBtn.textContent =
    engine === 'local-llm'
      ? '正在调用本机 Qwen3-8B 执行 6 节点工作流...'
      : '正在执行 6 节点 AI 工作流...';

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
    renderRunResult(data);
    await loadHistory();
    showToast(`工作流执行完成（${data.mode} / ${data.model || '-'}）`);
  } catch (err) {
    el.formError.textContent = `运行失败：${err.message}`;
    el.formError.hidden = false;
  } finally {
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

/**
 * 收集当前表格编辑数据，严格保留既有行的 status / conflictNote / conflictTypes，不破坏未裁决冲突状态
 */
function collectEditedTasks() {
  const rows = Array.from(el.tasksTableBody.querySelectorAll('tr[data-task-id]'));
  return rows.map((tr, idx) => {
    let conflictTypes = [];
    try {
      conflictTypes = JSON.parse(tr.dataset.conflictTypes || '[]');
    } catch {
      conflictTypes = [];
    }
    const noDueCheck = tr.querySelector('.js-no-due-confirm');
    const dueVal = tr.querySelector('.js-due').value.trim() || null;
    const evSelect = tr.querySelector('.js-evidence-select');
    const evVal = evSelect ? evSelect.value.trim() : tr.querySelector('.js-evidence').value.trim();

    return {
      id: tr.dataset.taskId || `task-${idx + 1}`,
      priority: tr.querySelector('.js-priority').value || 'P1',
      title: tr.querySelector('.js-title').value.trim(),
      owner: tr.querySelector('.js-owner').value.trim() || null,
      dueDate: dueVal,
      evidence: evVal,
      status: tr.dataset.status || 'needs_owner',
      conflictNote: tr.dataset.conflictNote || null,
      conflictTypes,
      noDueDateConfirmed: Boolean(noDueCheck && noDueCheck.checked) && !dueVal,
      isManualNew: tr.dataset.manualNew === '1'
    };
  });
}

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
});

el.confirmBtn.addEventListener('click', async () => {
  if (!currentRun) return;
  el.confirmBtn.disabled = true;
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
    if (!res.ok) {
      throw new Error(updated.message || '确认保存失败');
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
  } catch (err) {
    el.formError.textContent = `确认失败：${err.message}`;
    el.formError.hidden = false;
  } finally {
    el.confirmBtn.disabled = false;
  }
});

el.historyFilter.addEventListener('change', loadHistory);
el.refreshHistoryBtn.addEventListener('click', loadHistory);

renderPresets();
loadHealth();
loadHistory();
loadPromptsCatalog();
