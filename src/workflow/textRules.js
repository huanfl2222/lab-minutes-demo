/**
 * 共享中文会议纪要规则提取工具（供程序校验器与离线演示引擎复用，确保规则单一来源）
 */

export const EVIDENCE_SEPARATOR = ' / ';

export const NON_OWNER_WORDS = new Set([
  '大家', '我们', '你们', '他们', '课题组', '小组', '团队', '项目组', '老师们', '同学们',
  '目前', '暂时', '暂未', '待定', '需要', '必须', '应该', '记得', '务必', '计划', '要求',
  '后来', '另外', '同时', '并且', '以及', '关于', '针对', '会议', '讨论', '决定', '预计',
  '尽量', '尽快', '其中', '原则上', '周一', '周二', '周三', '周四', '周五', '周六', '周日',
  '周末', '本周', '下周', '这周', '月底', '明天', '今天', '后天', '原定', '改为', '改由',
  '提前', '推迟', '截止', '时间', '日期', '提交', '完成', '负责', '整理', '系统', '原型',
  '接口', '报告', '论文', '实验', '数据', '文档', '任务', '分工', '安排', '计划表', '补充',
  '但是', '不过', '然后', '最后', '此外', '如果', '因为', '所以', '本次', '这次', '下次',
  '辛苦', '辛苦了', '下午好', '上午好', '大家好', '谢谢'
]);

export const DEADLINE_REGEX =
  /(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?前?|\d{1,2}月\d{1,2}[日号]?(?:上午|下午|晚上)?前?|(?:本|下|这)?周[一二三四五六日天末](?:上午|下午|晚上)?前?|(?:今天|明天|后天|月底|周末)(?:上午|下午|晚上)?前?)/g;

export const ACTION_VERBS = [
  '提交', '交付', '交', '整理', '分析', '清洗', '撰写', '编写', '设计', '修改',
  '核对', '准备', '对接', '测试', '联调', '部署', '更新', '汇总', '落实', '制作',
  '评审', '审查', '复核', '完成', '跟进', '牵头', '负责'
];

export const ACTION_KEYWORDS = [
  ...ACTION_VERBS,
  '改由', '改为', '提前到', '推迟到', '截止', '截止时间'
];

export const CONFLICT_SIGNAL_WORDS = [
  '改由', '改为', '提前到', '推迟到', '顺延到', '延后到', '另说', '又说', '但是', '不过', '改成', '调整为', '冲突', '补充说'
];

export function splitSentences(rawText) {
  const matches = String(rawText || '').match(/[^。！？；\n]+[。！？；]?/g) || [];
  return matches.map((s) => s.trim()).filter(Boolean);
}

/**
 * 仅按带空格的多段证据分隔符 " / " 拆分，避免错误拆断日期如 "2026/12/25"
 */
export function splitEvidenceSegments(evidence) {
  if (typeof evidence !== 'string' || !evidence.trim()) return [];
  return evidence
    .split(/\s+\/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function extractDeadlines(sentence) {
  const found = [];
  for (const match of String(sentence || '').matchAll(DEADLINE_REGEX)) {
    const val = match[1].trim();
    if (val && !found.includes(val)) found.push(val);
  }
  return found;
}

export function normalizeDeadlineToken(dl) {
  return String(dl || '')
    .trim()
    .replace(/^(?:在|到|于)/, '')
    .replace(/(?:前|之前|以前|以内)$/, '');
}

export function deadlineMatchesEvidence(dueDate, evidence) {
  const trimmed = String(dueDate || '').trim();
  if (!trimmed) return true;
  const ev = String(evidence || '');
  if (ev.includes(trimmed)) return true;

  const normDue = normalizeDeadlineToken(trimmed);
  if (normDue && ev.includes(normDue)) return true;

  const evDeadlines = extractDeadlines(ev);
  return evDeadlines.some((d) => {
    const normEv = normalizeDeadlineToken(d);
    return normEv && normDue && (normEv.includes(normDue) || normDue.includes(normEv));
  });
}

export function isValidOwnerCandidate(name) {
  if (!name) return false;
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 4) return false;
  if (NON_OWNER_WORDS.has(trimmed)) return false;
  if (/^(本|下|这)?周[一二三四五六日天末]/.test(trimmed)) return false;
  if (/\d/.test(trimmed)) return false;
  return true;
}

export function extractOwners(sentence) {
  const owners = [];
  const text = String(sentence || '');
  const addOwner = (candidate) => {
    if (isValidOwnerCandidate(candidate) && !owners.includes(candidate)) {
      owners.push(candidate);
    }
  };

  // 模式 1：由/改由/交给/指派给/安排给 + 人名（支持后接“在/于+日期”如“原定由小王在2026/12/30前提交”）
  const byPattern =
    /(?:改由|由|交给|指派给|安排给)(小[\u4e00-\u9fa5]|老[\u4e00-\u9fa5]|[\u4e00-\u9fa5]{1,2}(?:同学|老师|博士|硕士|教授)|[\u4e00-\u9fa5]{2,3}?)(?=负责|来负责|牵头|跟进|完成|整理|提交|撰写|核对|修改|编写|制作|准备|对接|分析|清洗|在|于|[，,。！？；\s]|$)/g;
  for (const m of text.matchAll(byPattern)) {
    addOwner(m[1]);
  }

  // 模式 2：人名 + 负责/牵头/跟进（剔除前置介词避免匹配“由小张”）
  const rolePattern =
    /(?:^|[，,：:\s、])(?:改由|由|交给|指派给|安排给)?(小[\u4e00-\u9fa5]|老[\u4e00-\u9fa5]|[\u4e00-\u9fa5]{1,2}(?:同学|老师|博士|硕士|教授)|[\u4e00-\u9fa5]{2,3}?)(?=来?负责|牵头|跟进)/g;
  for (const m of text.matchAll(rolePattern)) {
    const cleaned = m[1].replace(/^(?:改由|由|交给|指派给|安排给)/, '');
    addOwner(cleaned);
  }

  // 模式 3：人名 + (可选“在”+完整日期/周次) + 明确动作
  const directPattern =
    /(?:^|[，,：:\s])(小[\u4e00-\u9fa5]|老[\u4e00-\u9fa5]|[\u4e00-\u9fa5]{1,2}(?:同学|老师|博士|硕士|教授))(?=(?:在?(?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]?|(?:本|下|这)?周[一二三四五六日天末]|今天|明天|后天|月底|周末)(?:上午|下午|晚上)?前?)?(?:提交|完成|整理|撰写|编写|修改|核对|准备|对接|分析|清洗|交))/g;
  for (const m of text.matchAll(directPattern)) {
    addOwner(m[1]);
  }

  return owners;
}

export function extractDistinctActions(sentence) {
  const specificVerbs = [
    '整理', '分析', '清洗', '撰写', '编写', '设计', '修改', '核对',
    '准备', '对接', '测试', '联调', '部署', '更新', '汇总', '评审', '审查', '复核', '提交', '交'
  ];
  const found = [];
  for (const v of specificVerbs) {
    if (sentence.includes(v)) {
      // 避免“提交”和“交”重复计入
      if (v === '交' && found.includes('提交')) continue;
      found.push(v);
    }
  }
  return found;
}

export function detectEvidenceConflicts(evidence) {
  const segments = splitEvidenceSegments(evidence);
  const owners = [];
  const deadlines = [];
  for (const seg of segments) {
    for (const o of extractOwners(seg)) {
      if (!owners.includes(o)) owners.push(o);
    }
    for (const d of extractDeadlines(seg)) {
      if (!deadlines.includes(d)) deadlines.push(d);
    }
  }

  const conflictTypes = [];
  if (owners.length > 1) conflictTypes.push('owner');
  if (deadlines.length > 1) conflictTypes.push('dueDate');
  return { owners, deadlines, conflictTypes, segments };
}

export function inferPriority({ dueDate, conflictNote, evidence }) {
  if (conflictNote) return 'P0';
  const combined = `${dueDate || ''} ${evidence || ''}`;
  if (/(?:紧急|务必|今天|明天|提前到|本周[一二三四五]|周五前)/.test(combined)) {
    return 'P0';
  }
  if (dueDate) return 'P1';
  return 'P2';
}

export function extractCoreNouns(text) {
  const cleaned = String(text || '').replace(/[，。！？；：:\s]/g, '');
  const keywords = [
    '开题报告', '实验报告', '测试报告', '压测报告', '调研报告', '综述报告', '项目报告', '中期报告',
    '总结报告', '文献综述表格', '文献综述', '访谈记录', '会议纪要', '系统原型', '原型设计', '原型',
    '需求文档', '接口文档', '部署手册', '接口测试', '压测脚本', '测试脚本', '迁移脚本',
    '论文初稿', '论文修改', '论文', '实验数据', '数据集', '实验方案', '演示视频', '演示PPT',
    '代码审查', '前端页面', '后端接口', '数据库', '演示文稿', 'PPT', '答辩材料', '经费预算', '报销明细', '报告'
  ];
  // 优先匹配更具体的长词，避免“开题报告”同时命中“报告”
  const matched = [];
  for (const kw of keywords) {
    if (cleaned.includes(kw) && !matched.some((m) => m.includes(kw))) {
      matched.push(kw);
    }
  }
  return matched;
}

export function cleanTaskTitle(sentence, owners, deadlines) {
  let title = String(sentence || '').replace(/[。！？；]+$/g, '').trim();
  title = title.replace(
    /^(?:后来|另外|然后|最后|此外|还有|同时)?(?:[\u4e00-\u9fa5]{1,3}(?:老师|同学|教授|博士)?)?(?:补充说|强调|提出|要求|表示|说)[，,:：\s]*/g,
    ''
  );

  for (const owner of owners) {
    title = title.replace(new RegExp(`(?:改由|由|交给|指派给|安排给)?${owner}(?:来?负责|牵头|跟进)?(?:在|于)?`, 'g'), '');
  }
  for (const dl of deadlines) {
    const escapedDl = dl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(`(?:截止时间(?:提前到|推迟到|顺延到|延后到|改为)?|在|于)?${escapedDl}`, 'g'), '');
  }
  title = title
    .replace(/(?:截止时间(?:提前到|推迟到|顺延到|延后到|改为)?|时间(?:提前到|推迟到|顺延到|延后到|改为)?)/g, '')
    .replace(/^[，,、：:\s的]+|[，,、：:\s]+$/g, '')
    .replace(/[，,]{2,}/g, '，')
    .trim();

  return title || String(sentence || '').replace(/[。！？；]+$/g, '').trim();
}

function extractBigrams(text) {
  const cleaned = String(text || '')
    .replace(/(?:截止时间|截止日期|原定|改由|改为|提前到|推迟到|顺延到|延后到|调整为|补充说|提醒|负责|完成|提交|整理|本周|下周|周一|周二|周三|周四|周五|周六|周日|上午|下午|晚上|明天|今天|后天)/g, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  const set = new Set();
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    set.add(cleaned.slice(i, i + 2));
  }
  return set;
}

function scoreTaskMatch(amendText, amendNouns, amendOwners, prevTask) {
  let score = 0;
  for (const n of amendNouns) {
    if (prevTask._nouns.includes(n)) score += 10;
  }
  const amendBigrams = extractBigrams(amendText);
  let overlap = 0;
  for (const bg of amendBigrams) {
    if (prevTask._bigrams.has(bg)) overlap += 1;
  }
  score += overlap * 2;
  for (const o of amendOwners) {
    if (prevTask._owners.includes(o)) score += 3;
  }
  return score;
}

/**
 * 程序级变更句归并：当 AI 节点一把同一任务的后文修改/冲突句（含“改为/改由/提前到/顺延到/补充说”等）
 * 误拆为第二条独立任务时，按核心名词 + 汉字二元组相似度精准归并回对应原任务，防止跨段误挂到相邻任务；
 * 对不含变更词且动作不同的任务（如“整理实验数据”与“分析实验数据”）绝不合并。
 */
export function consolidateAmendmentTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length <= 1) {
    return { tasks: tasks || [], mergedCount: 0 };
  }

  const consolidated = [];
  let mergedCount = 0;

  for (const task of tasks) {
    const ev = String(task.evidence || '').trim();
    const combined = `${task.title || ''} ${ev}`;
    const hasAmendmentSignal = CONFLICT_SIGNAL_WORDS.some((w) => ev.includes(w));
    const nouns = extractCoreNouns(combined);
    const owners = extractOwners(ev);
    const bigrams = extractBigrams(combined);

    let target = null;
    if (hasAmendmentSignal && consolidated.length > 0) {
      let bestTarget = null;
      let bestScore = 0;
      for (const prev of consolidated) {
        const sc = scoreTaskMatch(combined, nouns, owners, prev);
        if (sc > bestScore) {
          bestScore = sc;
          bestTarget = prev;
        }
      }
      if (bestTarget && bestScore >= 4) {
        target = bestTarget;
      } else if (nouns.length === 0 && bigrams.size <= 3) {
        // 仅当为纯代词极短变更句（如“时间改为周一”）时才回退归并到上一条任务
        target = consolidated[consolidated.length - 1];
      }
    }

    if (target) {
      const existingSegs = splitEvidenceSegments(target.evidence);
      const newSegs = splitEvidenceSegments(ev).filter((s) => !existingSegs.includes(s));
      if (newSegs.length > 0) {
        target.evidence = [...existingSegs, ...newSegs].join(EVIDENCE_SEPARATOR);
      }
      for (const n of nouns) {
        if (!target._nouns.includes(n)) target._nouns.push(n);
      }
      for (const o of owners) {
        if (!target._owners.includes(o)) target._owners.push(o);
      }
      for (const bg of bigrams) {
        target._bigrams.add(bg);
      }
      mergedCount += 1;
    } else {
      consolidated.push({
        id: task.id,
        title: task.title,
        evidence: ev,
        _nouns: [...nouns],
        _owners: [...owners],
        _bigrams: bigrams
      });
    }
  }

  const normalized = consolidated.map((t, idx) => ({
    id: `task-${idx + 1}`,
    title: t.title,
    evidence: t.evidence
  }));
  return { tasks: normalized, mergedCount };
}

/**
 * 从会议全文提取参会人候选名单（用于前端快捷点选拍板，避免手动打字）
 */
export function extractMeetingParticipants(rawText) {
  const participants = [];
  const add = (name) => {
    if (isValidOwnerCandidate(name) && !participants.includes(name)) {
      participants.push(name);
    }
  };

  for (const sentence of splitSentences(rawText)) {
    for (const o of extractOwners(sentence)) {
      add(o);
    }
    const speakerPattern =
      /(?:^|[，,。！？；\s])(小[\u4e00-\u9fa5]|老[\u4e00-\u9fa5]|[\u4e00-\u9fa5]{1,2}(?:同学|老师|博士|硕士|教授))(?=(?:补充说|强调|提出|要求|表示|说|提到|认为|建议|决定|确认))/g;
    for (const m of sentence.matchAll(speakerPattern)) {
      add(m[1]);
    }
  }
  return participants;
}

/**
 * 生成结构化 AI 决策建议（aiProposal），严格隔离于“事实层（owner/dueDate）”：
 * - 事实层保留原文核验结果（缺失/冲突为 null，零幻觉）
 * - 建议层结合大模型判断与原文时序变更规则，给出推荐项、候选芯片与理由，供人工一键拍板
 */
export function buildAiProposal({ task, rawText, llmProposal = null }) {
  if (!task) return null;
  const conflictTypes = Array.isArray(task.conflictTypes) ? task.conflictTypes : [];
  const isConflict = task.status === 'conflict' || conflictTypes.length > 0;
  const needsOwner = !task.owner && !task.ownerUnassignedConfirmed;

  if (!isConflict && !needsOwner) {
    return null;
  }

  const evidence = String(task.evidence || '');
  const { owners: conflictOwners, deadlines: conflictDeadlines } = detectEvidenceConflicts(evidence);
  const participants = extractMeetingParticipants(rawText);
  const hasAmendmentSignal = CONFLICT_SIGNAL_WORDS.some((w) => evidence.includes(w));

  const rawRecOwner =
    typeof llmProposal?.recommendedOwner === 'string' && llmProposal.recommendedOwner.trim()
      ? llmProposal.recommendedOwner.trim()
      : null;
  const rawRecDue =
    typeof llmProposal?.recommendedDueDate === 'string' && llmProposal.recommendedDueDate.trim()
      ? llmProposal.recommendedDueDate.trim()
      : null;
  const rawReason =
    typeof llmProposal?.reason === 'string' && llmProposal.reason.trim()
      ? llmProposal.reason.trim().slice(0, 140)
      : null;
  const rawConf = ['high', 'medium', 'low'].includes(llmProposal?.confidence)
    ? llmProposal.confidence
    : null;

  let recommendedOwner = task.owner || null;
  let recommendedDueDate = task.dueDate || null;
  let ownerUnassigned = false;
  let noDueDate = Boolean(task.noDueDateConfirmed);
  let ownerCandidates = [];
  let dueDateCandidates = [];
  const reasonParts = [];

  if (conflictTypes.includes('owner')) {
    const ordered = [...conflictOwners].reverse(); // 最新提及优先
    if (rawRecOwner && conflictOwners.includes(rawRecOwner)) {
      recommendedOwner = rawRecOwner;
    } else {
      recommendedOwner = ordered[0] || null;
    }
    ownerCandidates = [...new Set([recommendedOwner, ...ordered].filter(Boolean))];
    if (recommendedOwner) {
      reasonParts.push(
        hasAmendmentSignal
          ? `后文出现变更表述，建议负责人采纳最新决定「${recommendedOwner}」`
          : `原文提及多位负责人，建议采纳较后出现的「${recommendedOwner}」`
      );
    }
  } else if (needsOwner) {
    // 若因节点2异常回退导致 owner 为空，但原文证据里本就有唯一明确负责人，优先推荐该明确人选而非“暂不指派”
    if (conflictOwners.length === 1) {
      recommendedOwner = conflictOwners[0];
      ownerUnassigned = false;
      ownerCandidates = [...new Set([conflictOwners[0], ...participants])];
      reasonParts.push(`原文证据已明确负责人为「${conflictOwners[0]}」（因异常回退未自动落库，可直接一键拍板采纳）`);
    } else {
      // 若大模型结合全文上下文明确给出了候选人（且为本场参会人），仅作为候选建议供拍板，不写入事实层
      const llmValidParticipant =
        rawRecOwner &&
        participants.includes(rawRecOwner) &&
        llmProposal?.ownerUnassigned === false;

      if (llmValidParticipant) {
        recommendedOwner = rawRecOwner;
        ownerUnassigned = false;
        ownerCandidates = [...new Set([rawRecOwner, ...participants])];
        reasonParts.push(`原句未直写负责人，AI 结合上下文建议由「${rawRecOwner}」负责，也可直接拍板为暂不指派`);
      } else {
        recommendedOwner = null;
        ownerUnassigned = true;
        ownerCandidates = [...participants];
        reasonParts.push('原句未指定负责人，建议先拍板为「暂不指派（待认领）」完成归档，也可一键点选参会人指派');
      }
    }
  }

  if (conflictTypes.includes('dueDate')) {
    const orderedDeadlines = [...conflictDeadlines].reverse(); // 最新提及优先
    if (rawRecDue && conflictDeadlines.some((d) => deadlineMatchesEvidence(rawRecDue, d))) {
      recommendedDueDate = rawRecDue;
    } else {
      recommendedDueDate = orderedDeadlines[0] || null;
    }
    dueDateCandidates = [...new Set([recommendedDueDate, ...orderedDeadlines].filter(Boolean))];
    noDueDate = false;
    if (recommendedDueDate) {
      reasonParts.push(
        hasAmendmentSignal
          ? `截止时间后文已更新，建议采纳最新排期「${recommendedDueDate}」`
          : `原文出现多个截止时间，建议采纳较后出现的「${recommendedDueDate}」`
      );
    }
  } else if (!task.dueDate && !task.noDueDateConfirmed && conflictDeadlines.length === 1) {
    // 异常回退场景下原文已有唯一明确截止日期，一并放入推荐供一键拍板补全
    recommendedDueDate = conflictDeadlines[0];
    dueDateCandidates = [conflictDeadlines[0]];
    reasonParts.push(`原文证据包含明确截止日「${conflictDeadlines[0]}」`);
  }

  const confidence =
    rawConf ||
    (isConflict ? (hasAmendmentSignal ? 'high' : 'medium') : ownerUnassigned ? 'high' : 'medium');

  return {
    recommendedOwner,
    recommendedDueDate,
    ownerUnassigned,
    noDueDate,
    ownerCandidates,
    dueDateCandidates,
    confidence,
    reason: rawReason || reasonParts.join('；') || 'AI 已汇总候选方案，请直接点选或一键拍板确认'
  };
}
