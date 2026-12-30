import { sanitizeCsvFormula } from './exporter.js';

/**
 * 跨周例会任务聚合与成员负载统计模块（纯函数，便于后端路由与单元测试复用）
 * 覆盖 Codex R06/R07/R08/R11/R12：互斥负载分类、精确筛选范围导出、草稿明确标识、严格参数校验与保留名隔离
 */

export const ALLOWED_PROGRESS = new Set(['todo', 'in_progress', 'done']);
export const ALLOWED_BOARD_PROGRESS_FILTERS = new Set(['', 'all', 'open', 'todo', 'in_progress', 'done']);
export const ALLOWED_PRIORITIES = new Set(['P0', 'P1', 'P2']);
export const RESERVED_OWNER_NAMES = new Set(['__unassigned__', '__custom__']);
export const UNASSIGNED_OWNER_KEY = '__unassigned__';

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };
const PROGRESS_RANK = { in_progress: 0, todo: 1, done: 2 };

export function normalizeProgress(val) {
  return ALLOWED_PROGRESS.has(val) ? val : 'todo';
}

export function isReservedOwnerName(name) {
  return typeof name === 'string' && RESERVED_OWNER_NAMES.has(name.trim());
}

export function computeLoadLevel(openCount, p0OpenCount) {
  if (openCount === 0) return 'idle';
  if (openCount >= 4 || p0OpenCount >= 2) return 'high';
  if (openCount >= 2) return 'normal';
  return 'light';
}

/**
 * R11: 统一解析并严格校验 GET /api/board 与 GET /api/board/export 查询参数
 */
export function parseBoardQueryFilters(searchParams, { requireFormat = false } = {}) {
  const owner = (searchParams.get('owner') || '').trim();
  const priority = (searchParams.get('priority') || '').trim();
  const progress = (searchParams.get('progress') || '').trim();
  const runId = (searchParams.get('runId') || '').trim();
  const q = (searchParams.get('q') || '').trim();
  const includePendingRaw = (searchParams.get('includePending') || '').trim();
  const formatRaw = (searchParams.get('format') || '').trim().toLowerCase();

  if (priority && !ALLOWED_PRIORITIES.has(priority)) {
    return {
      ok: false,
      error: `非法的 priority 筛选值「${priority}」，仅允许 P0 / P1 / P2`,
      field: 'priority'
    };
  }
  if (!ALLOWED_BOARD_PROGRESS_FILTERS.has(progress)) {
    return {
      ok: false,
      error: `非法的 progress 筛选值「${progress}」，仅允许 all / open / todo / in_progress / done`,
      field: 'progress'
    };
  }
  if (includePendingRaw && includePendingRaw !== 'true' && includePendingRaw !== 'false') {
    return {
      ok: false,
      error: `非法的 includePending 参数「${includePendingRaw}」，仅允许 true 或 false`,
      field: 'includePending'
    };
  }

  let format = 'md';
  if (requireFormat) {
    if (formatRaw && formatRaw !== 'md' && formatRaw !== 'csv') {
      return {
        ok: false,
        error: `不支持的导出格式「${formatRaw}」，仅允许 md 或 csv`,
        field: 'format'
      };
    }
    format = formatRaw || 'md';
  }

  return {
    ok: true,
    filters: {
      owner,
      priority,
      progress,
      runId,
      q,
      includePending: includePendingRaw === 'true'
    },
    format
  };
}

/**
 * 从历史运行记录中聚合跨周任务、成员互斥负载与会议列表
 */
export function aggregateBoardData(runs = [], filters = {}) {
  const safeRuns = Array.isArray(runs) ? runs : [];
  const includePending = filters.includePending === true || filters.includePending === 'true';

  const pendingReviewRuns = safeRuns.filter(
    (r) => r.status === 'needs_review' || r.status === 'manual_fallback'
  );
  const pendingReviewTaskCount = pendingReviewRuns.reduce(
    (sum, r) => sum + (Array.isArray(r.tasks) ? r.tasks.length : 0),
    0
  );

  // 默认只聚合已拍板归档（completed）的会议任务，开启 includePending 时可预览待拍板草稿
  const eligibleRuns = safeRuns.filter((r) => {
    if (!Array.isArray(r.tasks) || r.tasks.length === 0) return false;
    if (r.status === 'completed') return true;
    return includePending && (r.status === 'needs_review' || r.status === 'manual_fallback');
  });

  const allItems = [];
  const meetings = [];
  const memberMap = new Map();
  let archivedMeetingCount = 0;
  let draftMeetingCount = 0;

  const ensureMember = (key, name, isUnassigned) => {
    if (!memberMap.has(key)) {
      memberMap.set(key, {
        key,
        name,
        isUnassigned,
        total: 0,
        open: 0,
        todo: 0,
        inProgress: 0,
        done: 0,
        p0Open: 0,
        // R06: 四个严格互斥桶（p0Open + nonP0InProgress + nonP0Todo + done === total）
        nonP0InProgress: 0,
        nonP0Todo: 0,
        loadLevel: 'idle'
      });
    }
    return memberMap.get(key);
  };

  for (const run of eligibleRuns) {
    const isDraftRun = run.status !== 'completed';
    if (isDraftRun) draftMeetingCount += 1;
    else archivedMeetingCount += 1;

    let runOpenCount = 0;
    for (const task of run.tasks) {
      const progress = normalizeProgress(task.progress);
      const priority = ALLOWED_PRIORITIES.has(task.priority) ? task.priority : 'P1';
      const rawOwner = typeof task.owner === 'string' && task.owner.trim() ? task.owner.trim() : null;
      // R12: 若历史脏数据里存在保留字，安全退回待认领，避免与内部键冲突
      const owner = rawOwner && !isReservedOwnerName(rawOwner) ? rawOwner : null;
      const isUnassigned = !owner;
      const memberKey = isUnassigned ? UNASSIGNED_OWNER_KEY : owner;
      const memberName = isUnassigned ? '待认领' : owner;

      const item = {
        runId: run.id,
        runTitle: run.title || run.id,
        runCreatedAt: run.createdAt || '',
        runStatus: run.status,
        isDraft: isDraftRun,
        taskId: String(task.id || '').trim(),
        title: String(task.title || '').trim(),
        owner,
        ownerUnassignedConfirmed: Boolean(task.ownerUnassignedConfirmed),
        dueDate: task.dueDate || null,
        noDueDateConfirmed: Boolean(task.noDueDateConfirmed),
        priority,
        status: task.status || 'verified',
        evidence: task.evidence || '',
        conflictNote: task.conflictNote || null,
        progress,
        progressUpdatedAt: task.progressUpdatedAt || null
      };
      allItems.push(item);

      const m = ensureMember(memberKey, memberName, isUnassigned);
      m.total += 1;
      if (progress === 'done') {
        m.done += 1;
      } else {
        m.open += 1;
        runOpenCount += 1;
        if (progress === 'in_progress') m.inProgress += 1;
        else m.todo += 1;

        if (priority === 'P0') {
          m.p0Open += 1;
        } else if (progress === 'in_progress') {
          m.nonP0InProgress += 1;
        } else {
          m.nonP0Todo += 1;
        }
      }
    }

    meetings.push({
      id: run.id,
      title: run.title || run.id,
      status: run.status,
      isDraft: isDraftRun,
      createdAt: run.createdAt || '',
      taskCount: run.tasks.length,
      openCount: runOpenCount
    });
  }

  const members = [...memberMap.values()]
    .map((m) => ({
      ...m,
      loadLevel: computeLoadLevel(m.open, m.p0Open)
    }))
    .sort((a, b) => {
      if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
      if (b.open !== a.open) return b.open - a.open;
      if (b.p0Open !== a.p0Open) return b.p0Open - a.p0Open;
      return b.total - a.total;
    });

  const ownerFilter = typeof filters.owner === 'string' && filters.owner.trim() ? filters.owner.trim() : '';
  const priorityFilter =
    typeof filters.priority === 'string' && ALLOWED_PRIORITIES.has(filters.priority.trim())
      ? filters.priority.trim()
      : '';
  const progressFilter = typeof filters.progress === 'string' ? filters.progress.trim() : '';
  const runIdFilter = typeof filters.runId === 'string' && filters.runId.trim() ? filters.runId.trim() : '';
  const q = typeof filters.q === 'string' ? filters.q.trim().toLowerCase() : '';

  const filteredTasks = allItems
    .filter((item) => {
      if (ownerFilter) {
        if (ownerFilter === UNASSIGNED_OWNER_KEY) {
          if (item.owner !== null) return false;
        } else if (item.owner !== ownerFilter) {
          return false;
        }
      }
      if (priorityFilter && item.priority !== priorityFilter) return false;
      if (progressFilter && progressFilter !== 'all') {
        if (progressFilter === 'open') {
          if (item.progress === 'done') return false;
        } else if (ALLOWED_PROGRESS.has(progressFilter)) {
          if (item.progress !== progressFilter) return false;
        }
      }
      if (runIdFilter && item.runId !== runIdFilter) return false;
      if (q) {
        const hay = `${item.title} ${item.owner || '待认领'} ${item.dueDate || ''} ${item.runTitle} ${item.evidence}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const prDiff = (PROGRESS_RANK[a.progress] ?? 9) - (PROGRESS_RANK[b.progress] ?? 9);
      if (prDiff !== 0) return prDiff;
      const prioDiff = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
      if (prioDiff !== 0) return prioDiff;
      return new Date(b.runCreatedAt).getTime() - new Date(a.runCreatedAt).getTime();
    });

  let todoCount = 0;
  let inProgressCount = 0;
  let doneCount = 0;
  let p0OpenCount = 0;
  let unassignedOpenCount = 0;

  for (const item of allItems) {
    if (item.progress === 'done') {
      doneCount += 1;
    } else {
      if (item.progress === 'in_progress') inProgressCount += 1;
      else todoCount += 1;
      if (item.priority === 'P0') p0OpenCount += 1;
      if (!item.owner) unassignedOpenCount += 1;
    }
  }

  // R07: 单独统计当前筛选集合的精确范围，供导出与提示准确展示
  const filteredArchivedRuns = new Set();
  const filteredDraftRuns = new Set();
  let filteredOpenCount = 0;
  let filteredDoneCount = 0;
  let filteredP0OpenCount = 0;
  let filteredDraftTaskCount = 0;

  for (const t of filteredTasks) {
    if (t.isDraft) {
      filteredDraftRuns.add(t.runId);
      filteredDraftTaskCount += 1;
    } else {
      filteredArchivedRuns.add(t.runId);
    }
    if (t.progress === 'done') {
      filteredDoneCount += 1;
    } else {
      filteredOpenCount += 1;
      if (t.priority === 'P0') filteredP0OpenCount += 1;
    }
  }

  const openCount = todoCount + inProgressCount;

  return {
    summary: {
      totalTasks: allItems.length,
      filteredCount: filteredTasks.length,
      todoCount,
      inProgressCount,
      doneCount,
      openCount,
      p0OpenCount,
      unassignedOpenCount,
      completionRate: allItems.length > 0 ? Number((doneCount / allItems.length).toFixed(4)) : 0,
      meetingCount: meetings.length,
      archivedMeetingCount,
      draftMeetingCount,
      includePending,
      pendingReviewRunCount: pendingReviewRuns.length,
      pendingReviewTaskCount
    },
    filteredSummary: {
      taskCount: filteredTasks.length,
      openCount: filteredOpenCount,
      doneCount: filteredDoneCount,
      p0OpenCount: filteredP0OpenCount,
      archivedMeetingCount: filteredArchivedRuns.size,
      draftMeetingCount: filteredDraftRuns.size,
      draftTaskCount: filteredDraftTaskCount
    },
    members,
    meetings,
    tasks: filteredTasks
  };
}

const PROGRESS_LABELS = {
  todo: '待办',
  in_progress: '进行中',
  done: '已完成'
};

export function exportBoardToMarkdown(boardData, filters = {}) {
  const ownerFilter = typeof filters.owner === 'string' && filters.owner.trim() ? filters.owner.trim() : '';
  const heading =
    ownerFilter === UNASSIGNED_OWNER_KEY
      ? '# 课题组跨周待认领任务清单'
      : ownerFilter
        ? `# @${ownerFilter} 跨周任务提醒清单`
        : '# 课题组跨周例会行动项总清单';

  const fs = boardData.filteredSummary || {
    taskCount: boardData.tasks.length,
    openCount: boardData.tasks.filter((t) => t.progress !== 'done').length,
    doneCount: boardData.tasks.filter((t) => t.progress === 'done').length,
    p0OpenCount: boardData.tasks.filter((t) => t.progress !== 'done' && t.priority === 'P0').length,
    archivedMeetingCount: new Set(boardData.tasks.filter((t) => !t.isDraft).map((t) => t.runId)).size,
    draftMeetingCount: new Set(boardData.tasks.filter((t) => t.isDraft).map((t) => t.runId)).size,
    draftTaskCount: boardData.tasks.filter((t) => t.isDraft).length
  };

  const scopeParts = [`${fs.archivedMeetingCount} 场已归档例会`];
  if (fs.draftMeetingCount > 0) {
    scopeParts.push(`${fs.draftMeetingCount} 场待拍板草稿（含 ${fs.draftTaskCount} 项未拍板任务）`);
  }

  const lines = [
    heading,
    '',
    `- **筛选范围**：${fs.taskCount} 项匹配任务（涉及 ${scopeParts.join(' + ')}）`,
    `- **当前清单进度**：待闭环 ${fs.openCount} 项（P0 紧急 ${fs.p0OpenCount} 项）｜ 已闭环 ${fs.doneCount} 项`,
    `- **全课题组总览**：共 ${boardData.summary.totalTasks} 项（待闭环 ${boardData.summary.openCount} 项 ｜ 已闭环 ${boardData.summary.doneCount} 项）`,
    ''
  ];

  if (fs.draftTaskCount > 0) {
    lines.push('> ⚠️ **提示**：本清单包含尚未完成人工拍板的草稿任务（已标注 `【待拍板草稿】`），请以最终拍板版本为准。', '');
  }

  if (boardData.tasks.length === 0) {
    lines.push('*(当前筛选条件下暂无任务)*', '');
    return `${lines.join('\n')}\n`;
  }

  for (const t of boardData.tasks) {
    const check = t.progress === 'done' ? 'x' : ' ';
    const ownerTag = t.owner ? `@${t.owner}` : '@待认领';
    const dueTag = t.dueDate
      ? `（截止：${t.dueDate}）`
      : t.noDueDateConfirmed
        ? '（暂不设截止日）'
        : '';
    const progTag = t.progress === 'in_progress' ? '【进行中】' : '';
    const draftTag = t.isDraft || t.runStatus !== 'completed' ? '【待拍板草稿】' : '';
    lines.push(
      `- [${check}] [${t.priority}] ${draftTag}${progTag}${t.title} — ${ownerTag}${dueTag} · 来源：${t.runTitle}`
    );
  }

  return `${lines.join('\n')}\n`;
}

export function exportBoardToCsv(boardData) {
  // R08: 增加「会议归档状态」列，清晰区分正式已归档与待拍板草稿
  const header = [
    '会议归档状态',
    '进度',
    '优先级',
    '任务内容',
    '负责人(owner)',
    '截止日期(dueDate)',
    '来源会议',
    '会议时间',
    '原文证据'
  ];
  const csvCell = (val) => `"${sanitizeCsvFormula(val).replaceAll('"', '""')}"`;

  const rows = (boardData.tasks || []).map((t) => [
    t.isDraft || t.runStatus !== 'completed' ? '待拍板草稿' : '已归档',
    PROGRESS_LABELS[t.progress] || t.progress,
    t.priority,
    t.title,
    t.owner ?? (t.ownerUnassignedConfirmed ? '暂不指派（待认领）' : ''),
    t.dueDate ?? (t.noDueDateConfirmed ? '暂不设截止日' : ''),
    t.runTitle,
    t.runCreatedAt,
    t.evidence || ''
  ]);
  const content = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  return `\uFEFF${content}\r\n`;
}
