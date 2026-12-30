/**
 * 任务清单导出工具（支持导出 Markdown 群发清单与 UTF-8 BOM CSV 表格）
 */

const STATUS_MAP = {
  completed: '已核验完成',
  needs_review: '待人工确认',
  manual_fallback: '异常回退人工',
  no_tasks: '未发现待办',
  verified: '已核验',
  needs_owner: '缺负责人',
  conflict: '信息矛盾',
  manual_confirmed: '人工已确认'
};

function formatOwnerText(task) {
  if (task.owner) return task.owner;
  if (task.ownerUnassignedConfirmed) return '暂不指派（已拍板待认领）';
  return '*(待确认)*';
}

function formatDueText(task) {
  if (task.dueDate) return task.dueDate;
  if (task.noDueDateConfirmed) return '暂不设截止日（人工已裁决）';
  return '*(未明确)*';
}

export function exportRunToMarkdown(record) {
  const m = record.metrics || {};
  const evPct =
    m.evidenceMatchRate === null || m.evidenceMatchRate === undefined
      ? '无待办项'
      : `${(m.evidenceMatchRate * 100).toFixed(0)}%`;

  const lines = [
    `# ${record.title}`,
    '',
    `- **运行 ID**：\`${record.id}\``,
    `- **核验状态**：${STATUS_MAP[record.status] || record.status}`,
    `- **运行模式**：${record.mode}（模型：${record.model || 'demo-mock-v1'}）`,
    `- **质量指标**：证据匹配率 ${evPct} ｜ 首次格式合格率 ${((m.firstPassFormatRate || 0) * 100).toFixed(0)}% ｜ 模型调用 ${m.llmCallCount || 0} 次 ｜ 耗时 ${m.totalDurationMs || 0} ms`,
    `- **更新时间**：${record.updatedAt}`,
    '',
    '## 会议原文',
    '',
    `> ${String(record.rawText || '').replace(/\n/g, '\n> ')}`,
    '',
    '## 核验后的任务清单',
    ''
  ];

  if (!record.tasks || record.tasks.length === 0) {
    lines.push('*(未发现具体待办任务)*', '');
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    '| 编号 | 优先级 | 任务内容 | 负责人 (owner) | 截止日期 (dueDate) | 状态 | 原文证据 |',
    '| :---: | :---: | :--- | :---: | :---: | :---: | :--- |'
  );

  for (const t of record.tasks) {
    const owner = formatOwnerText(t);
    const due = formatDueText(t);
    const prio = t.priority || 'P1';
    const status = STATUS_MAP[t.status] || t.status;
    const ev = String(t.evidence || '').replace(/\|/g, '\\|');
    lines.push(`| ${t.id} | ${prio} | ${String(t.title || '').replace(/\|/g, '\\|')} | ${owner} | ${due} | ${status} | ${ev} |`);
  }

  const conflicts = record.tasks.filter((t) => t.conflictNote);
  if (conflicts.length > 0) {
    lines.push('', '## 待裁决冲突项', '');
    for (const c of conflicts) {
      lines.push(`- **${c.id}（${c.title}）**：${c.conflictNote}`);
    }
  }

  lines.push('', '## 待办勾选列表（可直接粘贴至课题组群聊）', '');
  for (const t of record.tasks) {
    const ownerTag = t.owner
      ? `@${t.owner}`
      : t.ownerUnassignedConfirmed
        ? '@待认领（已拍板暂不指派）'
        : '@待认领';
    const dueTag = t.dueDate
      ? `（截止：${t.dueDate}）`
      : t.noDueDateConfirmed
        ? '（暂不设截止日）'
        : '';
    lines.push(`- [ ] [${t.priority || 'P1'}] ${t.title} — ${ownerTag}${dueTag}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * CSV 公式注入防护（R11）：对以 =、+、-、@ 或前导控制字符开头的不可信文本加单引号转义，保留引号转义与 UTF-8 BOM
 */
export function sanitizeCsvFormula(val) {
  const str = String(val ?? '');
  if (!str) return '';
  if (/^[\t\r\n]/.test(str) || /^[=+\-@]/.test(str.replace(/^[\u0000-\u0020]+/, ''))) {
    return `'${str}`;
  }
  return str;
}

function csvCell(val) {
  const safe = sanitizeCsvFormula(val);
  return `"${safe.replaceAll('"', '""')}"`;
}

export function exportRunToCsv(record) {
  const header = ['任务ID', '优先级', '任务内容', '负责人(owner)', '截止日期(dueDate)', '状态', '原文证据', '冲突说明'];
  const rows = (record.tasks || []).map((t) => [
    t.id,
    t.priority || 'P1',
    t.title,
    t.owner ?? (t.ownerUnassignedConfirmed ? '暂不指派（待认领）' : ''),
    t.dueDate ?? (t.noDueDateConfirmed ? '暂不设截止日' : ''),
    STATUS_MAP[t.status] || t.status,
    t.evidence || '',
    t.conflictNote || ''
  ]);
  const content = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  // 附带 UTF-8 BOM，避免 Windows Excel 直接打开中文乱码
  return `\uFEFF${content}\r\n`;
}
