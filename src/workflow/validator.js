import {
  splitEvidenceSegments,
  detectEvidenceConflicts,
  deadlineMatchesEvidence
} from './textRules.js';

/**
 * Node 3: 程序校验模块（五重硬校验）
 * 1. 结构与契约校验（JSON 解析、必填字段、拦截 assignee 改名、priority 枚举校验）
 * 2. 上下游任务对齐校验（对照 Node 1 清单：禁止漏项、重复 ID、未知 ID、篡改/串用跨任务证据、非空变空数组）
 * 3. 原文证据精确子串核验（仅按 " / " 拆分，不误拆日期 2026/12/25）
 * 4. 原文归属与日期依据核验（owner 与 dueDate 均须在对应任务的原证据中有依据，杜绝跨句借用）
 * 5. 隐性冲突漏报核验（原证据含多负责人/多日期时，严禁二选一，且 conflictNote 须体现冲突双方）
 */

const ALLOWED_PRIORITIES = new Set(['P0', 'P1', 'P2']);

export function parseJsonSafely(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, data: null, error: '模型返回为空字符串，无法解析 JSON' };
  }
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    const data = JSON.parse(cleaned);
    return { ok: true, data, error: null };
  } catch (err) {
    return { ok: false, data: null, error: `JSON 解析失败：${err.message}` };
  }
}

export function evidenceExistsInSource(evidence, rawText) {
  const segments = splitEvidenceSegments(evidence);
  if (segments.length === 0) return false;
  return segments.every((seg) => rawText.includes(seg));
}

function evidenceStaysWithinOriginal(candidateEvidence, originalEvidence) {
  const candSegments = splitEvidenceSegments(candidateEvidence);
  const origSegments = splitEvidenceSegments(originalEvidence);
  if (candSegments.length === 0 || origSegments.length === 0) return false;
  // 候选证据的每一段都必须包含在节点一原证据的某一段中（禁止把其他任务的句子拼进来）
  return candSegments.every((cSeg) => origSegments.some((oSeg) => oSeg.includes(cSeg)));
}

export function validateNode1Output(rawOutput, rawText) {
  const parsed = parseJsonSafely(rawOutput);
  if (!parsed.ok) {
    return {
      valid: false,
      schemaValid: false,
      businessValid: false,
      data: null,
      errors: [parsed.error]
    };
  }

  const data = parsed.data;
  const errors = [];
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) {
    return {
      valid: false,
      schemaValid: false,
      businessValid: false,
      data: null,
      errors: ['节点一输出缺少 tasks 数组']
    };
  }

  let businessValid = true;
  const seenIds = new Set();
  data.tasks.forEach((task, idx) => {
    const label = task?.id || `第 ${idx + 1} 项`;
    if (!task || typeof task !== 'object') {
      errors.push(`${label} 不是对象`);
      return;
    }
    if (typeof task.id !== 'string' || !task.id.trim()) {
      errors.push(`${label} 缺少非空字符串 id`);
    } else if (seenIds.has(task.id.trim())) {
      errors.push(`节点一输出存在重复任务 ID：${task.id}`);
    } else {
      seenIds.add(task.id.trim());
    }
    if (typeof task.title !== 'string' || !task.title.trim()) {
      errors.push(`${label} 缺少非空 title`);
    }
    if (typeof task.evidence !== 'string' || !task.evidence.trim()) {
      errors.push(`${label} 缺少非空 evidence`);
    } else if (!evidenceExistsInSource(task.evidence, rawText)) {
      businessValid = false;
      errors.push(`${label} 的原文证据「${task.evidence}」未在会议原文中找到精确匹配`);
    }
  });

  return {
    valid: errors.length === 0,
    schemaValid: errors.filter((e) => !e.includes('未在会议原文中')).length === 0,
    businessValid,
    data,
    errors
  };
}

export function validateNode2Output(rawOutput, rawText, node1Tasks = null) {
  const parsed = parseJsonSafely(rawOutput);
  if (!parsed.ok) {
    return {
      valid: false,
      schemaValid: false,
      businessValid: false,
      data: null,
      errors: [parsed.error],
      evidenceMatchCount: 0,
      totalTaskCount: 0
    };
  }

  const data = parsed.data;
  const schemaErrors = [];
  const businessErrors = [];

  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) {
    return {
      valid: false,
      schemaValid: false,
      businessValid: false,
      data: null,
      errors: ['节点二输出缺少 tasks 数组'],
      evidenceMatchCount: 0,
      totalTaskCount: 0
    };
  }

  // 上下游任务对齐准备：建立 Node 1 权威任务映射
  const expectedMap = new Map();
  if (Array.isArray(node1Tasks)) {
    for (const orig of node1Tasks) {
      expectedMap.set(orig.id, orig);
    }
    if (expectedMap.size > 0 && data.tasks.length === 0) {
      businessErrors.push(`节点二返回空任务列表，遗漏了节点一识别的全部 ${expectedMap.size} 项任务`);
    }
  }

  const seenIds = new Set();
  let evidenceMatchCount = 0;

  data.tasks.forEach((task, idx) => {
    const label = task?.id || `task-${idx + 1}`;
    if (!task || typeof task !== 'object') {
      schemaErrors.push(`${label} 结构不是合法对象`);
      return;
    }

    // 契约检查 1：显式拦截字段改名（严禁把 owner 改成 assignee）
    if ('assignee' in task && !('owner' in task)) {
      schemaErrors.push(`${label} 检测到违规字段 "assignee"，接口契约要求负责人字段必须为 "owner"`);
    }

    if (typeof task.id !== 'string' || !task.id.trim()) {
      schemaErrors.push(`${label} 缺少字符串类型 id`);
    } else {
      const tid = task.id.trim();
      if (seenIds.has(tid)) {
        businessErrors.push(`检测到重复任务 ID：${tid}`);
      } else {
        seenIds.add(tid);
      }
      if (expectedMap.size > 0 && !expectedMap.has(tid)) {
        businessErrors.push(`检测到节点一中不存在的未知任务 ID：${tid}`);
      }
    }

    if (typeof task.title !== 'string' || !task.title.trim()) {
      schemaErrors.push(`${label} 缺少非空字符串 title`);
    }
    if (!('owner' in task) || (task.owner !== null && typeof task.owner !== 'string')) {
      schemaErrors.push(`${label} 的 owner 字段必须为 string 或 null`);
    }
    if (!('dueDate' in task) || (task.dueDate !== null && typeof task.dueDate !== 'string')) {
      schemaErrors.push(`${label} 的 dueDate 字段必须为 string 或 null`);
    }
    if ('priority' in task && task.priority !== null && !ALLOWED_PRIORITIES.has(task.priority)) {
      schemaErrors.push(`${label} 的 priority 字段仅允许 P0 / P1 / P2`);
    }
    if ('conflictNote' in task && task.conflictNote !== null && typeof task.conflictNote !== 'string') {
      schemaErrors.push(`${label} 的 conflictNote 必须为 string 或 null`);
    }
    if (typeof task.evidence !== 'string' || !task.evidence.trim()) {
      schemaErrors.push(`${label} 缺少非空原文证据 evidence`);
      return;
    }

    const origTask = expectedMap.get(task.id);
    // 确定用于核验的权威证据（优先锁定节点一证据，防止节点二串用其他句子）
    const authoritativeEvidence = origTask ? origTask.evidence : task.evidence;

    // 业务核验 1：禁止节点二篡改或跨任务拼贴证据
    if (origTask && !evidenceStaysWithinOriginal(task.evidence, origTask.evidence)) {
      businessErrors.push(
        `${label} 的证据「${task.evidence}」超出了节点一锁定的原任务证据「${origTask.evidence}」，疑似跨任务串用证据`
      );
    }

    // 业务核验 2：原文证据必须精确存在于会议原文中
    const evidenceMatched = evidenceExistsInSource(task.evidence, rawText);
    if (evidenceMatched) {
      evidenceMatchCount += 1;
    } else {
      businessErrors.push(`${label} 的证据「${task.evidence}」不是会议原文的精确子串，疑似模型编造`);
    }

    // 业务核验 3：严格基于原任务证据检查负责人（防止跨句借用）
    const normalizedOwner = typeof task.owner === 'string' ? task.owner.trim() : null;
    if (normalizedOwner && !authoritativeEvidence.includes(normalizedOwner)) {
      businessErrors.push(
        `${label}（「${task.title}」）的负责人「${normalizedOwner}」未出现在原任务证据「${authoritativeEvidence}」中，疑似相邻任务跨句误归属，必须核对原文并将未明确的负责人置为 null`
      );
    }

    // 业务核验 4：严格基于原任务证据检查截止日期（防止无依据编造或跨句串用日期）
    const normalizedDue = typeof task.dueDate === 'string' ? task.dueDate.trim() : null;
    if (normalizedDue && !deadlineMatchesEvidence(normalizedDue, authoritativeEvidence)) {
      businessErrors.push(
        `${label}（「${task.title}」）的截止日期「${normalizedDue}」在原任务证据「${authoritativeEvidence}」中无依据，疑似跨句串用或编造，必须置为 null`
      );
    }

    // 业务核验 5：隐性冲突漏报拦截 + 核对冲突说明是否体现双方关键项
    const { owners: ownersInEvidence, deadlines: deadlinesInEvidence } =
      detectEvidenceConflicts(authoritativeEvidence);
    const conflictText = typeof task.conflictNote === 'string' ? task.conflictNote.trim() : '';
    const hasConflictNote = conflictText.length > 0;

    if (ownersInEvidence.length > 1) {
      if (!hasConflictNote || normalizedOwner !== null) {
        businessErrors.push(
          `${label} 原任务证据存在多个冲突负责人（${ownersInEvidence.join(' vs ')}），严禁擅自二选一，必须将 owner 置为 null 并在 conflictNote 中保留双方原话`
        );
      } else {
        const missingSide = ownersInEvidence.find((o) => !conflictText.includes(o));
        if (missingSide) {
          businessErrors.push(
            `${label} 的 conflictNote 遗漏了冲突方「${missingSide}」，必须完整保留双方原话`
          );
        }
      }
    }

    if (deadlinesInEvidence.length > 1) {
      if (!hasConflictNote || normalizedDue !== null) {
        businessErrors.push(
          `${label} 原任务证据存在多个冲突截止日期（${deadlinesInEvidence.join(' vs ')}），严禁擅自二选一，必须将 dueDate 置为 null 并在 conflictNote 中保留双方原话`
        );
      } else {
        const missingDate = deadlinesInEvidence.find(
          (d) => !deadlineMatchesEvidence(d, conflictText)
        );
        if (missingDate) {
          businessErrors.push(
            `${label} 的 conflictNote 遗漏了冲突日期「${missingDate}」，必须完整保留双方原话`
          );
        }
      }
    }
  });

  // 业务核验 6：检查是否遗漏了节点一的任何任务 ID
  if (expectedMap.size > 0) {
    const missingIds = [...expectedMap.keys()].filter((id) => !seenIds.has(id));
    if (missingIds.length > 0) {
      businessErrors.push(`节点二遗漏了节点一识别的任务：${missingIds.join('、')}`);
    }
  }

  const errors = [...schemaErrors, ...businessErrors];
  return {
    valid: errors.length === 0,
    schemaValid: schemaErrors.length === 0,
    businessValid: businessErrors.length === 0,
    data,
    errors,
    evidenceMatchCount,
    totalTaskCount: data.tasks.length
  };
}
