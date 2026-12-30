/**
 * 前端纯逻辑状态模块（同时供 public/app.js 与 node:test 单元测试复用）
 * 涵盖：区间证据高亮（严格半开重叠）、待处理分诊统计、无截止日裁决保留、动态引擎配置与异步过期响应防抖
 */

export function splitSourceSentences(rawText) {
  const matches = String(rawText || '').match(/[^。！？；\n]+[。！？；]?/g) || [];
  return matches.map((s) => s.trim()).filter(Boolean);
}

/**
 * R12 & CR06: 基于原始字符串计算全部命中区间，仅合并严格重叠区间（curr.start < prev.end），
 * 保留相邻重复匹配（如 'abab' 匹配 'ab' 返回 2 个独立区间供逐个循环定位）
 */
export function computeHighlightRanges(rawText, evidences = []) {
  const source = String(rawText || '');
  if (!source) return [];

  const list = Array.isArray(evidences) ? evidences : evidences ? [evidences] : [];
  const segments = list
    .flatMap((ev) => String(ev || '').split(/\s+\/\s+/))
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) return [];

  const rawRanges = [];
  const uniqueSegs = [...new Set(segments)];
  for (const seg of uniqueSegs) {
    let from = 0;
    while (from <= source.length - seg.length) {
      const idx = source.indexOf(seg, from);
      if (idx === -1) break;
      rawRanges.push({ start: idx, end: idx + seg.length });
      from = idx + seg.length;
    }
  }

  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [rawRanges[0]];
  for (let i = 1; i < rawRanges.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = rawRanges[i];
    // 严格重叠才合并（半开区间 [start, end)），相邻区间保持独立以便准确计数和循环跳转
    if (curr.start < prev.end) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }

  return merged.map((r, index) => ({
    index,
    start: r.start,
    end: r.end,
    text: source.slice(r.start, r.end)
  }));
}

export function normalizeTaskForEditor(task) {
  const owner = typeof task.owner === 'string' && task.owner.trim() ? task.owner.trim() : null;
  const dueDate = typeof task.dueDate === 'string' && task.dueDate.trim() ? task.dueDate.trim() : null;
  return {
    id: String(task.id || '').trim(),
    title: String(task.title || '').trim(),
    owner,
    dueDate,
    priority: ['P0', 'P1', 'P2'].includes(task.priority) ? task.priority : 'P1',
    evidence: String(task.evidence || '').trim(),
    status: task.status || 'needs_owner',
    conflictNote: task.conflictNote ? String(task.conflictNote) : null,
    conflictTypes: Array.isArray(task.conflictTypes) ? [...task.conflictTypes] : [],
    noDueDateConfirmed: dueDate ? false : Boolean(task.noDueDateConfirmed),
    ownerUnassignedConfirmed: owner ? false : Boolean(task.ownerUnassignedConfirmed),
    aiProposal: task.aiProposal && typeof task.aiProposal === 'object' ? { ...task.aiProposal } : null,
    isManualNew: Boolean(task.isManualNew)
  };
}

export function isTaskPending(task) {
  const conflictTypes = Array.isArray(task.conflictTypes) ? task.conflictTypes : [];
  const unresolvedOwnerConflict = conflictTypes.includes('owner') && !task.owner && !task.ownerUnassignedConfirmed;
  const unresolvedDueConflict = conflictTypes.includes('dueDate') && !task.dueDate && !task.noDueDateConfirmed;
  const hasConflict =
    unresolvedOwnerConflict ||
    unresolvedDueConflict ||
    (task.status === 'conflict' && conflictTypes.length === 0);
  const missingOwner = !task.owner && !task.ownerUnassignedConfirmed;
  return hasConflict || missingOwner;
}

export function computeTriageSummary(tasks = []) {
  let conflictCount = 0;
  let missingOwnerCount = 0;
  let doneCount = 0;

  for (const t of tasks) {
    const conflictTypes = Array.isArray(t.conflictTypes) ? t.conflictTypes : [];
    const unresolvedOwnerConflict = conflictTypes.includes('owner') && !t.owner && !t.ownerUnassignedConfirmed;
    const unresolvedDueConflict = conflictTypes.includes('dueDate') && !t.dueDate && !t.noDueDateConfirmed;
    const hasConflict =
      unresolvedOwnerConflict ||
      unresolvedDueConflict ||
      (t.status === 'conflict' && conflictTypes.length === 0);
    if (hasConflict) {
      conflictCount += 1;
    } else if (!t.owner && !t.ownerUnassignedConfirmed) {
      missingOwnerCount += 1;
    } else {
      doneCount += 1;
    }
  }

  return {
    total: tasks.length,
    conflictCount,
    missingOwnerCount,
    doneCount,
    pendingCount: conflictCount + missingOwnerCount
  };
}

/**
 * 将单条任务的 AI 决策建议应用为待提交状态（人工只需一键拍板，无需手填）
 */
export function applyAiProposalToTask(rawTask) {
  const task = normalizeTaskForEditor(rawTask);
  if (!isTaskPending(task)) return task;

  const proposal = task.aiProposal || {};
  const next = { ...task, conflictTypes: [...task.conflictTypes] };

  if (next.conflictTypes.includes('owner') || (!next.owner && !next.ownerUnassignedConfirmed)) {
    if (proposal.recommendedOwner) {
      next.owner = String(proposal.recommendedOwner).trim();
      next.ownerUnassignedConfirmed = false;
    } else {
      next.owner = null;
      next.ownerUnassignedConfirmed = true;
    }
    next.conflictTypes = next.conflictTypes.filter((c) => c !== 'owner');
  }

  if (next.conflictTypes.includes('dueDate')) {
    if (proposal.recommendedDueDate) {
      next.dueDate = String(proposal.recommendedDueDate).trim();
      next.noDueDateConfirmed = false;
    } else {
      next.dueDate = null;
      next.noDueDateConfirmed = true;
    }
    next.conflictTypes = next.conflictTypes.filter((c) => c !== 'dueDate');
  } else if (!next.dueDate && !next.noDueDateConfirmed && proposal.recommendedDueDate) {
    next.dueDate = String(proposal.recommendedDueDate).trim();
    next.noDueDateConfirmed = false;
  }

  if (!isTaskPending(next)) {
    next.status = 'manual_confirmed';
  }
  return next;
}

export function applyAllAiProposals(tasks = []) {
  return tasks.map((t) => applyAiProposalToTask(t));
}

/**
 * CR05: 从上次定位的任务 ID 之后循环查找下一个待处理任务 ID
 */
export function findNextPendingTaskId(tasks = [], lastTaskId = null) {
  const pendingIds = tasks.filter((t) => isTaskPending(t)).map((t) => t.id);
  if (pendingIds.length === 0) return null;
  if (!lastTaskId) return pendingIds[0];
  const idx = pendingIds.indexOf(lastTaskId);
  if (idx === -1) return pendingIds[0];
  return pendingIds[(idx + 1) % pendingIds.length];
}

/**
 * R06 & CR07: 动态读取健康接口实际生效的超时与重试配置，避免硬编码与后端配置冲突
 */
export function resolveEffectiveEngineInfo(selectedEngine, healthSnapshot = null) {
  const localReady = Boolean(healthSnapshot?.localLlm?.ready);
  const localModel = healthSnapshot?.localLlm?.modelName || 'Qwen3-8B-Q4_K_M';
  const localDevice = healthSnapshot?.localLlm?.device || '本机算力';
  const cloudConfigured = Boolean(healthSnapshot?.cloudConfigured);
  const maxRetries = typeof healthSnapshot?.maxTimeoutRetries === 'number' ? healthSnapshot.maxTimeoutRetries : 1;
  const localTimeoutSec = Math.round((healthSnapshot?.localTimeoutMs || 150000) / 1000);
  const cloudTimeoutSec = Math.round((healthSnapshot?.cloudTimeoutMs || 15000) / 1000);
  const retryDesc = maxRetries > 0 ? `全流程最多重试 ${maxRetries} 次` : '已配置为不自动重试（超时即转人工）';

  let effective = selectedEngine || 'demo-mock';
  if (effective === 'auto') {
    if (localReady) effective = 'local-llm';
    else if (cloudConfigured) effective = 'live-llm';
    else effective = 'demo-mock';
  }

  if (effective === 'local-llm') {
    return {
      engine: 'local-llm',
      label: `本机大模型 ${localModel}（${localDevice}）`,
      expectedRange: '预计 15–45 秒（含冲突自动修正时约 25–55 秒）',
      timeoutNote: `单次调用超时阈值 ${localTimeoutSec} 秒，${retryDesc}，超限自动转人工回退`,
      isSlow: true
    };
  }
  if (effective === 'live-llm') {
    return {
      engine: 'live-llm',
      label: `云端 API（${healthSnapshot?.model || 'OpenAI 兼容接口'}）`,
      expectedRange: '预计 3–15 秒',
      timeoutNote: `单次调用超时阈值 ${cloudTimeoutSec} 秒，${retryDesc}`,
      isSlow: true
    };
  }
  return {
    engine: 'demo-mock',
    label: '离线规则演示引擎（demo-mock）',
    expectedRange: '预计 < 1 秒',
    timeoutNote: `本地确定性规则引擎（${retryDesc}），支持故障注入演示`,
    isSlow: false
  };
}

/**
 * R05, CR01, CR02: 异步请求序号与编辑版本协调器
 * - 历史加载同时校验 viewSeq 与 editVersion，防止响应前新编辑被旧点击覆盖
 * - 保存同时校验 runId、viewSeq 与 editVersion，防止保存期间新编辑被旧 PATCH 覆盖
 */
export function createAsyncGuard() {
  let viewSeq = 0;
  let editVersion = 0;
  let currentRunId = null;

  return {
    getState() {
      return { viewSeq, editVersion, currentRunId };
    },
    markViewChanged(runId = null) {
      viewSeq += 1;
      currentRunId = runId;
      return viewSeq;
    },
    markEdited() {
      editVersion += 1;
      return editVersion;
    },
    beginHistoryLoad() {
      viewSeq += 1;
      return { reqSeq: viewSeq, startEditVersion: editVersion };
    },
    canApplyHistoryLoad(token) {
      return token.reqSeq === viewSeq && token.startEditVersion === editVersion;
    },
    beginAnalyze() {
      return { startViewSeq: viewSeq, startEditVersion: editVersion, startRunId: currentRunId };
    },
    shouldAutoRenderAnalyzeResult(token) {
      return token.startViewSeq === viewSeq && token.startEditVersion === editVersion;
    },
    beginSave(runId) {
      return { runId, startViewSeq: viewSeq, startEditVersion: editVersion };
    },
    canApplySaveResult(token) {
      return (
        token.runId === currentRunId &&
        token.startViewSeq === viewSeq &&
        token.startEditVersion === editVersion
      );
    }
  };
}

/**
 * R02/R04/R13/R14/R21: 跨周看板纯状态协调器
 * - 复合键 (runId, taskId) 锁集合：在看板与列表视图切换和重绘期间保持幂等去重
 * - 待请求筛选 (pendingFilters) 与已提交展示快照 (committedFilters) 分离：导出与视图切换严格使用已提交快照
 * - 复制请求序号守卫与失效筛选检测（会议/成员消失时自动发现并清理）
 */
export function createBoardControllerState() {
  const defaultFilters = () => ({
    owner: '',
    priority: '',
    progress: '',
    runId: '',
    q: '',
    includePending: false
  });

  let pendingFilters = defaultFilters();
  let committedFilters = defaultFilters();
  let viewMode = 'kanban';
  let filterVersion = 0;
  let loadSeq = 0;
  let copySeq = 0;
  let navSeq = 0;
  let claimSessionSeq = 0;
  let isLoading = false;
  let isStale = false;
  const inFlightTasks = new Set();

  const taskKey = (runId, taskId) => `${String(runId)}::${String(taskId)}`;

  return {
    getPendingFilters() {
      return { ...pendingFilters };
    },
    getCommittedFilters() {
      return { ...committedFilters };
    },
    getViewMode() {
      return viewMode;
    },
    setViewMode(mode) {
      viewMode = mode === 'list' ? 'list' : 'kanban';
    },
    isLoading() {
      return isLoading;
    },
    isStale() {
      return isStale;
    },
    updateFilter(patch) {
      pendingFilters = { ...pendingFilters, ...patch };
      filterVersion += 1;
      copySeq += 1; // R14: 筛选变化立即使进行中的旧复制请求失效
      isStale = true;
      return { ...pendingFilters };
    },
    resetFilters() {
      const keepPending = pendingFilters.includePending;
      pendingFilters = { ...defaultFilters(), includePending: keepPending };
      filterVersion += 1;
      copySeq += 1;
      isStale = true;
      return { ...pendingFilters };
    },
    beginLoad() {
      loadSeq += 1;
      isLoading = true;
      return {
        seq: loadSeq,
        startFilterVersion: filterVersion,
        filtersSnapshot: { ...pendingFilters }
      };
    },
    commitLoad(token) {
      if (token.seq !== loadSeq) return false;
      committedFilters = { ...token.filtersSnapshot };
      isLoading = false;
      // R04: 若请求返回前防抖窗口内又修改了筛选，保持 isStale=true 禁止导出失配数据
      isStale = token.startFilterVersion !== filterVersion;
      return true;
    },
    failLoad(token) {
      if (token.seq !== loadSeq) return false;
      isLoading = false;
      isStale = true;
      return true;
    },
    reconcileAgainstBoard(board) {
      const validMeetingIds = new Set((board?.meetings || []).map((m) => m.id));
      const validMemberKeys = new Set((board?.members || []).map((m) => m.key));
      let changed = false;
      if (pendingFilters.runId && !validMeetingIds.has(pendingFilters.runId)) {
        pendingFilters.runId = '';
        changed = true;
      }
      if (pendingFilters.owner && !validMemberKeys.has(pendingFilters.owner)) {
        pendingFilters.owner = '';
        changed = true;
      }
      if (changed) {
        filterVersion += 1;
        copySeq += 1;
        isStale = true;
      }
      return changed;
    },
    tryLockTask(runId, taskId) {
      const k = taskKey(runId, taskId);
      if (inFlightTasks.has(k)) return false;
      inFlightTasks.add(k);
      return true;
    },
    unlockTask(runId, taskId) {
      inFlightTasks.delete(taskKey(runId, taskId));
    },
    isTaskLocked(runId, taskId) {
      return inFlightTasks.has(taskKey(runId, taskId));
    },
    beginCopy(label) {
      copySeq += 1;
      return {
        seq: copySeq,
        startFilterVersion: filterVersion,
        filtersSnapshot: { ...committedFilters },
        label
      };
    },
    isCopyCurrent(token) {
      return token.seq === copySeq && token.startFilterVersion === filterVersion;
    },
    beginNav() {
      navSeq += 1;
      return navSeq;
    },
    cancelNav() {
      navSeq += 1;
      return navSeq;
    },
    isNavCurrent(seq) {
      return seq === navSeq;
    },
    // R05: 认领弹窗会话序号守卫，防止关闭旧弹窗并打开新任务弹窗后被延迟响应污染
    beginClaimSession() {
      claimSessionSeq += 1;
      return claimSessionSeq;
    },
    cancelClaimSession() {
      claimSessionSeq += 1;
      return claimSessionSeq;
    },
    isClaimSessionCurrent(seq) {
      return seq === claimSessionSeq;
    }
  };
}

/**
 * R01/R03: 将看板 PATCH 结果安全合并进工作台当前记录
 * - 若服务端返回完整最新 run，直接采用完整记录确保多窗口并发修改全部同步；
 * - 若仅传单任务，仅当本地 updatedAt 与 previousUpdatedAt 一致时才推进版本号，绝不掩盖其他窗口的并发修改。
 */
export function mergeBoardTaskIntoRun(run, updatedTask, updatedAt, { previousUpdatedAt = null, fullRun = null } = {}) {
  if (!run) return run;
  if (fullRun && fullRun.id === run.id) {
    return {
      ...fullRun,
      tasks: Array.isArray(fullRun.tasks) ? fullRun.tasks.map((t) => ({ ...t })) : []
    };
  }
  if (!updatedTask) return run;
  const targetId = String(updatedTask.id || '').trim();
  const nextTasks = (run.tasks || []).map((t) =>
    String(t.id || '').trim() === targetId
      ? {
          ...t,
          owner: updatedTask.owner ?? null,
          ownerUnassignedConfirmed: Boolean(updatedTask.ownerUnassignedConfirmed),
          progress: updatedTask.progress || t.progress || 'todo',
          progressUpdatedAt: updatedTask.progressUpdatedAt || null,
          status: updatedTask.status || t.status,
          conflictTypes: Array.isArray(updatedTask.conflictTypes) ? [...updatedTask.conflictTypes] : t.conflictTypes,
          aiProposal: updatedTask.aiProposal ?? t.aiProposal ?? null
        }
      : t
  );
  const canAdvanceVersion = !previousUpdatedAt || !run.updatedAt || run.updatedAt === previousUpdatedAt;
  return {
    ...run,
    tasks: nextTasks,
    updatedAt: canAdvanceVersion ? (updatedAt || run.updatedAt) : run.updatedAt
  };
}
