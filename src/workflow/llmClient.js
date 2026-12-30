import {
  EVIDENCE_SEPARATOR,
  ACTION_KEYWORDS,
  CONFLICT_SIGNAL_WORDS,
  splitSentences,
  splitEvidenceSegments,
  extractDeadlines,
  extractOwners,
  extractDistinctActions,
  extractCoreNouns,
  cleanTaskTitle,
  detectEvidenceConflicts,
  inferPriority
} from './textRules.js';

/**
 * 模型调用客户端（三引擎统一适配）：
 * 1. local-llm：调用本机 GGUF 推理服务（Qwen3-8B-Q4_K_M / node-llama-cpp），启用 JSON 约束与关闭冗余思考；
 * 2. live-llm：调用云端 OpenAI 兼容 /chat/completions 接口；
 * 3. demo-mock：离线规则演示引擎，并支持可控故障注入，验证程序校验拦截与单次修正机制。
 */

export class LlmTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LlmTimeoutError';
    this.code = 'LLM_TIMEOUT';
  }
}

export function stripThinkingTags(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function mockExtractTasksNode1(rawText) {
  const sentences = splitSentences(rawText);
  const taskGroups = [];

  for (const sentence of sentences) {
    const hasAction = ACTION_KEYWORDS.some((kw) => sentence.includes(kw));
    if (!hasAction) continue;

    const isConflictUpdate = CONFLICT_SIGNAL_WORDS.some((w) => sentence.includes(w));
    const currentNouns = extractCoreNouns(sentence);
    const currentActions = extractDistinctActions(sentence);
    const selfOwners = extractOwners(sentence);
    const selfDeadlines = extractDeadlines(sentence);
    const isSelfContainedConflict = selfOwners.length > 1 || selfDeadlines.length > 1;

    let matchedGroup = null;
    if (taskGroups.length > 0 && !isSelfContainedConflict) {
      // 仅当存在明确变更/冲突信号，或者动作一致（非“整理 vs 分析”两项不同动作）时才归并同一任务
      for (const group of taskGroups) {
        const sharedNoun = currentNouns.find((noun) => group.nouns.includes(noun));
        if (!sharedNoun) continue;

        if (isConflictUpdate) {
          matchedGroup = group;
          break;
        }

        const hasConflictingDistinctAction =
          currentActions.length > 0 &&
          group.actions.length > 0 &&
          !currentActions.some((a) => group.actions.includes(a));

        if (!hasConflictingDistinctAction && currentActions.length === 0) {
          matchedGroup = group;
          break;
        }
      }

      // 若为纯代词修改句（无独立新核心名词，含“改为/改由/提前到”等信号），归并到上一任务
      if (!matchedGroup && isConflictUpdate && currentNouns.length === 0) {
        const lastGroup = taskGroups[taskGroups.length - 1];
        if (lastGroup && selfDeadlines.length + selfOwners.length > 0) {
          matchedGroup = lastGroup;
        }
      }
    }

    if (matchedGroup) {
      matchedGroup.evidences.push(sentence);
      for (const n of currentNouns) {
        if (!matchedGroup.nouns.includes(n)) matchedGroup.nouns.push(n);
      }
      for (const a of currentActions) {
        if (!matchedGroup.actions.includes(a)) matchedGroup.actions.push(a);
      }
    } else {
      taskGroups.push({
        title: cleanTaskTitle(sentence, selfOwners, selfDeadlines),
        evidences: [sentence],
        nouns: currentNouns,
        actions: currentActions
      });
    }
  }

  // 若全文未包含任何具体待办动作（如“大家辛苦了。”），严格返回空数组，不把第一句强行当任务
  return {
    tasks: taskGroups.map((g, idx) => ({
      id: `task-${idx + 1}`,
      title: g.title,
      evidence: g.evidences.join(EVIDENCE_SEPARATOR)
    }))
  };
}

function mockExtractOwnersNode2(node1Tasks) {
  const result = node1Tasks.map((item) => {
    const { owners: allOwners, deadlines: allDeadlines, segments } =
      detectEvidenceConflicts(item.evidence);

    const conflicts = [];
    let owner = allOwners.length === 1 ? allOwners[0] : null;
    let dueDate = allDeadlines.length === 1 ? allDeadlines[0] : null;

    if (allOwners.length > 1) {
      conflicts.push(`负责人存在冲突（${allOwners.join(' vs ')}）`);
      owner = null;
    }
    if (allDeadlines.length > 1) {
      conflicts.push(`截止日期存在冲突（${allDeadlines.join(' vs ')}）`);
      dueDate = null;
    }

    const conflictNote =
      conflicts.length > 0
        ? `${conflicts.join('；')}。保留双方原话：『${segments.join('』 vs 『')}』，请人工裁决最终方案。`
        : null;

    return {
      id: item.id,
      title: item.title,
      owner,
      dueDate,
      priority: inferPriority({ dueDate, conflictNote, evidence: item.evidence }),
      evidence: item.evidence,
      conflictNote
    };
  });

  return { tasks: result };
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(12, Math.ceil(String(text).length * 0.75));
}

export class LlmClient {
  constructor(config) {
    this.config = config;
  }

  async callOpenAiCompatible({ baseUrl, apiKey, model, prompt, timeoutMs, isLocal = false }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const payload = {
        model,
        temperature: 0.1,
        max_tokens: isLocal ? 2048 : 1536,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ]
      };

      if (isLocal) {
        payload.response_format = { type: 'json_object' };
        payload.chat_template_kwargs = {
          enable_thinking: Boolean(this.config.localLlmEnableThinking)
        };
      }

      let response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (isLocal && response.status === 400) {
        const fallbackPayload = {
          model,
          temperature: 0.1,
          max_tokens: 1536,
          messages: payload.messages
        };
        response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(fallbackPayload),
          signal: controller.signal
        });
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`${isLocal ? '本地大模型' : '云端 LLM'} 接口返回 HTTP ${response.status}: ${errBody.slice(0, 220)}`);
      }

      const json = await response.json();
      const rawContent = json?.choices?.[0]?.message?.content || '';
      const content = stripThinkingTags(rawContent);
      const tokens =
        json?.usage?.total_tokens ||
        estimateTokens(prompt.system + prompt.user + content);
      const tokensPerSecond = json?.timings?.predicted_per_second
        ? Number(json.timings.predicted_per_second.toFixed(1))
        : null;

      return {
        content,
        tokens,
        tokensPerSecond,
        provider: isLocal ? `local-llm(${model})` : `live-llm(${model})`
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new LlmTimeoutError(`${isLocal ? '本地大模型' : '模型'}调用超过 ${timeoutMs}ms 阈值发生超时`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async invoke({ step, prompt, context, simulate = {}, callState = {}, engine = 'demo-mock' }) {
    const timeoutMode = simulate.timeoutMode || 'none';

    // 故障注入 1：模拟服务超时
    if (timeoutMode === 'always') {
      throw new LlmTimeoutError('[模拟故障：持续超时] 模型服务响应超时（超出超时阈值）');
    }
    if (timeoutMode === 'once' && !callState.simulatedTimeoutTriggered) {
      callState.simulatedTimeoutTriggered = true;
      throw new LlmTimeoutError('[模拟故障：单次超时] 模型服务首次调用超时，等待重试');
    }
    if (timeoutMode === 'eachNodeOnce' && !callState[`timeout_${step}`]) {
      callState[`timeout_${step}`] = true;
      throw new LlmTimeoutError(`[模拟故障：${step} 首次超时] 模型服务响应超时`);
    }

    // 故障注入 2：模拟异常格式 / 字段改名为 assignee
    if (
      step === 'node2_extract_owners' &&
      (simulate.invalidFormatOnce || simulate.alwaysInvalidFormat) &&
      !callState.simulatedInvalidFormatTriggered
    ) {
      callState.simulatedInvalidFormatTriggered = true;
      const base = mockExtractOwnersNode2(context.node1Tasks);
      const renamed = base.tasks.map(({ owner, ...rest }) => ({
        ...rest,
        assignee: owner
      }));
      const badContent = JSON.stringify({ tasks: renamed }, null, 2);
      return {
        content: badContent,
        tokens: estimateTokens(prompt.user + badContent),
        provider: 'simulated-fault(invalid-format)'
      };
    }

    if (step === 'node4_repair' && simulate.alwaysInvalidFormat) {
      const stillBroken = '{ "tasks": [ broken_json_output_without_closing';
      return {
        content: stillBroken,
        tokens: estimateTokens(prompt.user + stillBroken),
        provider: 'simulated-fault(always-invalid-format)'
      };
    }

    // 故障注入 3：模拟相邻任务跨句误归属
    if (
      step === 'node2_extract_owners' &&
      simulate.misassignOwnerOnce &&
      !callState.simulatedMisassignTriggered
    ) {
      callState.simulatedMisassignTriggered = true;
      const base = mockExtractOwnersNode2(context.node1Tasks);
      const knownOwner = base.tasks.find((t) => t.owner)?.owner || '小林';
      const poisoned = base.tasks.map((t, idx) => {
        if (!t.owner && idx === 0) {
          return { ...t, owner: knownOwner };
        }
        return t;
      });
      const content = JSON.stringify({ tasks: poisoned }, null, 2);
      return {
        content,
        tokens: estimateTokens(prompt.user + content),
        provider: 'simulated-fault(cross-sentence-misassign)'
      };
    }

    // 故障注入 4：模拟面对冲突原文时模型擅自二选一
    if (
      step === 'node2_extract_owners' &&
      simulate.silentConflictPickOnce &&
      !callState.simulatedSilentConflictTriggered
    ) {
      callState.simulatedSilentConflictTriggered = true;
      const base = mockExtractOwnersNode2(context.node1Tasks);
      const poisoned = base.tasks.map((t) => {
        if (!t.conflictNote) return t;
        const segments = splitEvidenceSegments(t.evidence);
        const owners = segments.flatMap((s) => extractOwners(s));
        const deadlines = segments.flatMap((s) => extractDeadlines(s));
        return {
          ...t,
          owner: owners[owners.length - 1] || t.owner,
          dueDate: deadlines[deadlines.length - 1] || t.dueDate,
          conflictNote: null
        };
      });
      const content = JSON.stringify({ tasks: poisoned }, null, 2);
      return {
        content,
        tokens: estimateTokens(prompt.user + content),
        provider: 'simulated-fault(silent-conflict-pick)'
      };
    }

    // 故障注入 5：模拟节点二漏掉任务并串用全文证据（审阅问题 #2 反例）
    if (
      step === 'node2_extract_owners' &&
      simulate.dropTaskAndStitchOnce &&
      !callState.simulatedDropStitchTriggered
    ) {
      callState.simulatedDropStitchTriggered = true;
      const first = context.node1Tasks[0];
      const base = mockExtractOwnersNode2(context.node1Tasks);
      const otherOwner = base.tasks.find((t) => t.owner)?.owner || '小林';
      const poisoned = [
        {
          id: first.id,
          title: first.title,
          owner: otherOwner,
          dueDate: '周五前',
          priority: 'P0',
          evidence: context.rawText,
          conflictNote: null
        }
      ];
      const content = JSON.stringify({ tasks: poisoned }, null, 2);
      return {
        content,
        tokens: estimateTokens(prompt.user + content),
        provider: 'simulated-fault(drop-task-and-stitch)'
      };
    }

    // 故障注入 6：模拟节点二返回空数组（审阅问题 #2 反例）
    if (
      step === 'node2_extract_owners' &&
      simulate.emptyTasksOnce &&
      !callState.simulatedEmptyTasksTriggered
    ) {
      callState.simulatedEmptyTasksTriggered = true;
      const content = JSON.stringify({ tasks: [] });
      return {
        content,
        tokens: estimateTokens(prompt.user + content),
        provider: 'simulated-fault(empty-tasks)'
      };
    }

    // 故障注入 7：模拟节点二填入无依据截止日期（审阅问题 #2 反例）
    if (
      step === 'node2_extract_owners' &&
      simulate.hallucinateDueDateOnce &&
      !callState.simulatedHallucinateDueTriggered
    ) {
      callState.simulatedHallucinateDueTriggered = true;
      const base = mockExtractOwnersNode2(context.node1Tasks);
      const poisoned = base.tasks.map((t) => (!t.dueDate ? { ...t, dueDate: '周五前' } : t));
      const content = JSON.stringify({ tasks: poisoned }, null, 2);
      return {
        content,
        tokens: estimateTokens(prompt.user + content),
        provider: 'simulated-fault(hallucinate-due-date)'
      };
    }

    // 引擎分发 1：本地大模型（Qwen3-8B-Q4_K_M / node-llama-cpp）
    if (engine === 'local-llm') {
      return await this.callOpenAiCompatible({
        baseUrl: this.config.localLlmBaseUrl,
        apiKey: '',
        model: this.config.localLlmModelName,
        prompt,
        timeoutMs: this.config.localLlmTimeoutMs,
        isLocal: true
      });
    }

    // 引擎分发 2：云端 OpenAI 兼容大模型
    if (engine === 'live-llm') {
      return await this.callOpenAiCompatible({
        baseUrl: this.config.llmBaseUrl,
        apiKey: this.config.llmApiKey,
        model: this.config.llmModel,
        prompt,
        timeoutMs: this.config.llmTimeoutMs,
        isLocal: false
      });
    }

    // 引擎分发 3：离线规则演示引擎（demo-mock）
    let data;
    if (step === 'node1_extract_tasks') {
      data = mockExtractTasksNode1(context.rawText);
    } else if (step === 'node2_extract_owners' || step === 'node4_repair') {
      data = mockExtractOwnersNode2(context.node1Tasks);
    } else {
      throw new Error(`未知的工作流模型节点：${step}`);
    }

    const content = JSON.stringify(data, null, 2);
    return {
      content,
      tokens: estimateTokens(prompt.system + prompt.user + content),
      provider: 'demo-mock'
    };
  }
}
