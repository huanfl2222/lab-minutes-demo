import crypto from 'node:crypto';
import {
  buildTaskExtractionPrompt,
  buildOwnerExtractionPrompt,
  buildRepairPrompt
} from '../prompts/meetingPrompts.js';
import { LlmClient, LlmTimeoutError } from './llmClient.js';
import { validateNode1Output, validateNode2Output, evidenceExistsInSource } from './validator.js';
import { detectEvidenceConflicts, inferPriority, consolidateAmendmentTasks, buildAiProposal } from './textRules.js';

/**
 * 6 节点 AI 工作流编排器（聚焦核心业务流程，支持本地 Qwen3-8B / 云端 API / 离线演示三引擎）
 * - 整次分析全局共享超时重试预算（MAX_TIMEOUT_RETRIES = 1）与自动修正上限（MAX_REPAIR_ATTEMPTS = 1）
 * - 节点一确定权威任务 ID 与原证据，节点二只补充字段，节点三执行五重硬校验
 * - 冲突任务由程序统一标定 priority = "P0" 并携带 conflictTypes（['owner'] / ['dueDate']）供人工裁决
 */
export class MeetingWorkflowOrchestrator {
  constructor(config, runStore, localLlmManager = null) {
    this.config = config;
    this.runStore = runStore;
    this.localLlmManager = localLlmManager;
    this.llmClient = new LlmClient(config);
  }

  async resolveEngine(requestedEngine = 'auto') {
    const req = (requestedEngine || this.config.defaultEngine || 'auto').trim();

    if (req === 'demo-mock') {
      return { engine: 'demo-mock', modelName: 'demo-mock-v1' };
    }

    if (req === 'local-llm') {
      const health = this.localLlmManager ? await this.localLlmManager.probeHealth(1500) : { ready: false };
      if (!health.ready) {
        const err = new Error(
          `本地大模型 ${this.config.localLlmModelName} 尚未就绪，请先点击「启动 Qwen3-8B」等待加载完成后重试。`
        );
        err.statusCode = 400;
        throw err;
      }
      return { engine: 'local-llm', modelName: this.config.localLlmModelName };
    }

    if (req === 'live-llm') {
      if (!this.config.llmApiKey) {
        const err = new Error('尚未在 .env 中配置云端 LLM_API_KEY，无法使用云端 API 引擎。');
        err.statusCode = 400;
        throw err;
      }
      return { engine: 'live-llm', modelName: this.config.llmModel };
    }

    // auto 模式：本地模型已就绪 -> 优先使用本地 Qwen3-8B；否则云端 API；否则离线演示
    if (this.localLlmManager) {
      const health = await this.localLlmManager.probeHealth(1000);
      if (health.ready) {
        return { engine: 'local-llm', modelName: this.config.localLlmModelName };
      }
    }
    if (this.config.llmApiKey) {
      return { engine: 'live-llm', modelName: this.config.llmModel };
    }
    return { engine: 'demo-mock', modelName: 'demo-mock-v1' };
  }

  /**
   * 整次分析流程全局共享超时重试预算（metrics.timeoutRetries < maxTimeoutRetries）
   */
  async invokeWithTimeoutRetry({ step, prompt, context, simulate, callState, trace, metrics, engine }) {
    while (true) {
      const startedAt = Date.now();
      try {
        metrics.llmCallCount += 1;
        const result = await this.llmClient.invoke({
          step,
          prompt,
          context,
          simulate,
          callState,
          engine
        });
        metrics.estimatedTokens += result.tokens || 0;
        if (result.tokensPerSecond) {
          metrics.tokensPerSecond = result.tokensPerSecond;
        }
        return { ok: true, result, durationMs: Date.now() - startedAt };
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const isTimeout = err instanceof LlmTimeoutError || err?.code === 'LLM_TIMEOUT';
        if (isTimeout && metrics.timeoutRetries < this.config.maxTimeoutRetries) {
          metrics.timeoutRetries += 1;
          trace.push({
            node: `${step}_retry`,
            label: `全局超时重试（${step}）`,
            type: 'control',
            status: 'retrying',
            durationMs,
            summary: `${err.message}；消耗整次分析第 ${metrics.timeoutRetries}/${this.config.maxTimeoutRetries} 次超时重试额度`,
            detail: { error: err.message, usedRetries: metrics.timeoutRetries, maxRetries: this.config.maxTimeoutRetries }
          });
          continue;
        }
        return {
          ok: false,
          error: err.message || '模型调用失败',
          isTimeout,
          durationMs
        };
      }
    }
  }

  async run({ title, rawText, simulate = {}, engine: requestedEngine = 'auto', persist = true }) {
    const resolved = await this.resolveEngine(requestedEngine);
    const activeEngine = resolved.engine;
    const activeModel = resolved.modelName;

    const runStart = Date.now();
    const runId = `run-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const trace = [];
    const callState = {};

    const metrics = {
      evidenceMatchRate: null,
      firstPassFormatRate: 0,
      totalDurationMs: 0,
      llmCallCount: 0,
      repairAttempts: 0,
      timeoutRetries: 0,
      estimatedTokens: 0,
      tokensPerSecond: null
    };

    let firstPassFormatChecks = 0;
    let firstPassFormatSuccess = 0;

    let finalTasks = [];
    let finalStatus = 'completed';
    let requiresHumanReview = false;
    let reviewReasons = [];
    let errorMessage = null;

    // ------------------------------------------------------------------
    // Node 1: AI 节点一 —— 识别任务并锁定权威 ID 与原文精确子串证据
    // ------------------------------------------------------------------
    const prompt1 = buildTaskExtractionPrompt(rawText);
    const node1Call = await this.invokeWithTimeoutRetry({
      step: 'node1_extract_tasks',
      prompt: prompt1,
      context: { rawText },
      simulate,
      callState,
      trace,
      metrics,
      engine: activeEngine
    });

    if (!node1Call.ok) {
      trace.push({
        node: 'node1_extract_tasks',
        label: 'AI节点1：任务与原文证据识别',
        type: 'ai',
        status: 'failed',
        durationMs: node1Call.durationMs,
        summary: `调用失败（已达全局重试上限）：${node1Call.error}`,
        detail: { engine: activeEngine, promptSystem: prompt1.system, error: node1Call.error }
      });

      finalStatus = 'manual_fallback';
      requiresHumanReview = true;
      errorMessage = node1Call.error;
      reviewReasons = [`模型服务不可用或超时（全流程已重试 ${metrics.timeoutRetries}/${this.config.maxTimeoutRetries} 次），已停止调用并转人工处理`];

      trace.push({
        node: 'node5_human_routing',
        label: '分支路由：异常回退人工处理',
        type: 'decision',
        status: 'fallback',
        durationMs: 1,
        summary: reviewReasons[0],
        detail: { reviewReasons }
      });

      return this.finalizeAndPersist({
        runId,
        title,
        rawText,
        simulate,
        activeEngine,
        activeModel,
        persist,
        finalStatus,
        requiresHumanReview,
        reviewReasons,
        errorMessage,
        finalTasks: [],
        trace,
        metrics,
        firstPassFormatChecks,
        firstPassFormatSuccess,
        runStart
      });
    }

    firstPassFormatChecks += 1;
    const node1Validation = validateNode1Output(node1Call.result.content, rawText);
    if (node1Validation.schemaValid) {
      firstPassFormatSuccess += 1;
    }

    if (!node1Validation.valid) {
      trace.push({
        node: 'node1_extract_tasks',
        label: 'AI节点1：任务与原文证据识别',
        type: 'ai',
        status: 'failed',
        durationMs: node1Call.durationMs,
        provider: node1Call.result.provider,
        summary: `输出校验未通过：${node1Validation.errors.join('；')}`,
        detail: {
          promptSystem: prompt1.system,
          rawOutput: node1Call.result.content,
          errors: node1Validation.errors
        }
      });
      finalStatus = 'manual_fallback';
      requiresHumanReview = true;
      errorMessage = node1Validation.errors.join('；');
      reviewReasons = ['AI节点1未能提取合规的原文证据，已转人工处理'];
      return this.finalizeAndPersist({
        runId,
        title,
        rawText,
        simulate,
        activeEngine,
        activeModel,
        persist,
        finalStatus,
        requiresHumanReview,
        reviewReasons,
        errorMessage,
        finalTasks: [],
        trace,
        metrics,
        firstPassFormatChecks,
        firstPassFormatSuccess,
        runStart
      });
    }

    const rawNode1Tasks = node1Validation.data.tasks;
    const { tasks: node1Tasks, mergedCount } = consolidateAmendmentTasks(rawNode1Tasks);
    trace.push({
      node: 'node1_extract_tasks',
      label: 'AI节点1：任务与原文证据识别',
      type: 'ai',
      status: 'success',
      durationMs: node1Call.durationMs,
      provider: node1Call.result.provider,
      summary:
        node1Tasks.length === 0
          ? `未在原文中发现具体待办任务（来源：${node1Call.result.provider}）`
          : `识别出 ${node1Tasks.length} 项任务并锁定权威 ID 与原文证据${mergedCount > 0 ? `（程序已自动归并 ${mergedCount} 条同对象变更冲突句）` : ''}（来源：${node1Call.result.provider}${node1Call.result.tokensPerSecond ? `，${node1Call.result.tokensPerSecond} tok/s` : ''}）`,
      detail: {
        promptSystem: prompt1.system,
        outputPreview: node1Tasks,
        mergedAmendmentCount: mergedCount
      }
    });

    // 原文确实不含待办任务（例如“大家辛苦了。”），优雅结束无需强行制造待认领项
    if (node1Tasks.length === 0) {
      finalStatus = 'no_tasks';
      requiresHumanReview = false;
      reviewReasons = [];
      trace.push({
        node: 'node5_human_routing',
        label: '分支路由节点5：无待办判定',
        type: 'decision',
        status: 'success',
        durationMs: 1,
        summary: '原文未发现具体待办事项，无需触发节点二与人工审核',
        detail: { finalStatus }
      });
      return this.finalizeAndPersist({
        runId,
        title,
        rawText,
        simulate,
        activeEngine,
        activeModel,
        persist,
        finalStatus,
        requiresHumanReview,
        reviewReasons,
        errorMessage,
        finalTasks: [],
        trace,
        metrics,
        firstPassFormatChecks,
        firstPassFormatSuccess,
        runStart
      });
    }

    // ------------------------------------------------------------------
    // Node 2: AI 节点二 —— 按节点一权威清单逐项补充负责人、截止日期与冲突说明
    // ------------------------------------------------------------------
    const prompt2 = buildOwnerExtractionPrompt(rawText, node1Tasks);
    const node2Call = await this.invokeWithTimeoutRetry({
      step: 'node2_extract_owners',
      prompt: prompt2,
      context: { rawText, node1Tasks },
      simulate,
      callState,
      trace,
      metrics,
      engine: activeEngine
    });

    if (!node2Call.ok) {
      trace.push({
        node: 'node2_extract_owners',
        label: 'AI节点2：负责人与截止时间提取',
        type: 'ai',
        status: 'failed',
        durationMs: node2Call.durationMs,
        summary: `调用失败（已达全局重试上限）：${node2Call.error}`,
        detail: { promptSystem: prompt2.system, error: node2Call.error }
      });
      finalStatus = 'manual_fallback';
      requiresHumanReview = true;
      errorMessage = node2Call.error;
      reviewReasons = ['AI节点2超时或调用失败，已保留节点1识别的任务框架供人工补充'];
      finalTasks = node1Tasks.map((t) => {
        const det = detectEvidenceConflicts(t.evidence);
        const hasConflict = det.conflictTypes.length > 0;
        const baseTask = {
          id: t.id,
          title: t.title,
          owner: null,
          dueDate: null,
          priority: hasConflict ? 'P0' : 'P1',
          evidence: t.evidence,
          status: hasConflict ? 'conflict' : 'needs_owner',
          conflictNote: hasConflict ? `自动校验未通过已转人工，原句存在疑似冲突：${t.evidence}` : null,
          conflictTypes: det.conflictTypes,
          noDueDateConfirmed: false,
          ownerUnassignedConfirmed: false
        };
        return {
          ...baseTask,
          aiProposal: buildAiProposal({ task: baseTask, rawText })
        };
      });
      return this.finalizeAndPersist({
        runId,
        title,
        rawText,
        simulate,
        activeEngine,
        activeModel,
        persist,
        finalStatus,
        requiresHumanReview,
        reviewReasons,
        errorMessage,
        finalTasks,
        trace,
        metrics,
        firstPassFormatChecks,
        firstPassFormatSuccess,
        runStart
      });
    }

    trace.push({
      node: 'node2_extract_owners',
      label: 'AI节点2：负责人与截止时间提取',
      type: 'ai',
      status: 'success',
      durationMs: node2Call.durationMs,
      provider: node2Call.result.provider,
      summary: `已完成负责人与截止时间结构化提取（来源：${node2Call.result.provider}${node2Call.result.tokensPerSecond ? `，${node2Call.result.tokensPerSecond} tok/s` : ''}）`,
      detail: {
        promptSystem: prompt2.system,
        rawOutput: node2Call.result.content
      }
    });

    // ------------------------------------------------------------------
    // Node 3: 程序校验节点 —— 五重硬校验（严格对齐 node1Tasks）
    // ------------------------------------------------------------------
    const valStart = Date.now();
    firstPassFormatChecks += 1;
    let currentRawOutput = node2Call.result.content;
    let validation = validateNode2Output(currentRawOutput, rawText, node1Tasks);
    if (validation.schemaValid) {
      firstPassFormatSuccess += 1;
    }

    trace.push({
      node: 'node3_program_validator',
      label: '程序节点3：契约对齐与原文归属/日期/冲突校验',
      type: 'program',
      status: validation.valid ? 'success' : 'warning',
      durationMs: Date.now() - valStart,
      summary: validation.valid
        ? `校验通过：${validation.evidenceMatchCount}/${validation.totalTaskCount} 条任务与节点一完全对齐，无漏项、无串用证据、无跨句归属或冲突漏报`
        : `校验拦截 ${validation.errors.length} 项异常：${validation.errors.join('；')}`,
      detail: {
        schemaValid: validation.schemaValid,
        businessValid: validation.businessValid,
        errors: validation.errors
      }
    });

    // ------------------------------------------------------------------
    // Node 4: 条件分支 —— 异常自动修正节点（严格上限 MAX_REPAIR_ATTEMPTS = 1）
    // ------------------------------------------------------------------
    while (!validation.valid && metrics.repairAttempts < this.config.maxRepairAttempts) {
      metrics.repairAttempts += 1;
      const repairPrompt = buildRepairPrompt(rawText, node1Tasks, currentRawOutput, validation.errors);
      const repairCall = await this.invokeWithTimeoutRetry({
        step: 'node4_repair',
        prompt: repairPrompt,
        context: { rawText, node1Tasks },
        simulate,
        callState,
        trace,
        metrics,
        engine: activeEngine
      });

      if (!repairCall.ok) {
        trace.push({
          node: 'node4_repair',
          label: `AI修正节点4（第 ${metrics.repairAttempts}/${this.config.maxRepairAttempts} 次）`,
          type: 'ai',
          status: 'failed',
          durationMs: repairCall.durationMs,
          summary: `修正调用失败：${repairCall.error}`,
          detail: { error: repairCall.error }
        });
        errorMessage = repairCall.error;
        break;
      }

      currentRawOutput = repairCall.result.content;
      const revalStart = Date.now();
      validation = validateNode2Output(currentRawOutput, rawText, node1Tasks);
      trace.push({
        node: 'node4_repair',
        label: `AI修正节点4（第 ${metrics.repairAttempts}/${this.config.maxRepairAttempts} 次）`,
        type: 'ai',
        status: validation.valid ? 'success' : 'failed',
        durationMs: repairCall.durationMs + (Date.now() - revalStart),
        provider: repairCall.result.provider,
        summary: validation.valid
          ? '模型修正后复检通过，已修复契约、漏项、串用证据、跨句归属或冲突遗漏错误'
          : `修正后仍未通过校验：${validation.errors.join('；')}`,
        detail: {
          promptUser: repairPrompt.user,
          repairedOutput: currentRawOutput,
          revalidationErrors: validation.errors
        }
      });
    }

    // ------------------------------------------------------------------
    // Node 5: 分支路由 —— 输出合格 / 缺失与冲突待人工确认 / 重试失败保留原清单转人工
    // ------------------------------------------------------------------
    const routeStart = Date.now();
    if (!validation.valid) {
      finalStatus = 'manual_fallback';
      requiresHumanReview = true;
      errorMessage = `自动修正达上限（${this.config.maxRepairAttempts} 次）仍校验失败：${validation.errors.join('；')}`;
      reviewReasons = [errorMessage, '已停止调用模型，保留节点一权威任务清单交由人工编辑'];
      finalTasks = node1Tasks.map((t) => {
        const det = detectEvidenceConflicts(t.evidence);
        const hasConflict = det.conflictTypes.length > 0;
        const baseTask = {
          id: t.id,
          title: t.title,
          owner: null,
          dueDate: null,
          priority: hasConflict ? 'P0' : 'P1',
          evidence: t.evidence,
          status: hasConflict ? 'conflict' : 'needs_owner',
          conflictNote: hasConflict ? `自动校验未通过已转人工，原句存在疑似冲突：${t.evidence}` : null,
          conflictTypes: det.conflictTypes,
          noDueDateConfirmed: false,
          ownerUnassignedConfirmed: false
        };
        return {
          ...baseTask,
          aiProposal: buildAiProposal({ task: baseTask, rawText })
        };
      });

      trace.push({
        node: 'node5_human_routing',
        label: '分支路由节点5：重试失败转人工',
        type: 'decision',
        status: 'fallback',
        durationMs: Date.now() - routeStart,
        summary: errorMessage,
        detail: { reviewReasons }
      });
    } else {
      const node1Map = new Map(node1Tasks.map((t) => [String(t.id).trim(), t]));
      finalTasks = validation.data.tasks.map((t) => {
        const normId = String(t.id).trim();
        const orig = node1Map.get(normId);
        const authoritativeEvidence = orig ? orig.evidence.trim() : t.evidence.trim();
        const owner = typeof t.owner === 'string' && t.owner.trim() ? t.owner.trim() : null;
        const dueDate = typeof t.dueDate === 'string' && t.dueDate.trim() ? t.dueDate.trim() : null;
        const conflictNote =
          typeof t.conflictNote === 'string' && t.conflictNote.trim() ? t.conflictNote.trim() : null;

        const detected = detectEvidenceConflicts(authoritativeEvidence);
        const conflictTypes = [...detected.conflictTypes];
        if (conflictNote && conflictTypes.length === 0) {
          if (!owner) conflictTypes.push('owner');
          if (!dueDate) conflictTypes.push('dueDate');
        }

        // 程序统一保障：凡冲突任务优先级一律强制设为 P0（修复真实模型偶发标为 P2 的问题）
        const priority = conflictNote
          ? 'P0'
          : t.priority && ['P0', 'P1', 'P2'].includes(t.priority)
            ? t.priority
            : inferPriority({ dueDate, conflictNote, evidence: authoritativeEvidence });

        let status = 'verified';
        if (conflictNote) {
          status = 'conflict';
          const detailTypes = conflictTypes.map((ct) => (ct === 'owner' ? '负责人' : '截止日期')).join('、');
          reviewReasons.push(
            `${t.id}（「${t.title}」）存在${detailTypes || '信息'}冲突，需人工裁决`
          );
        } else if (!owner) {
          status = 'needs_owner';
          reviewReasons.push(`${t.id}（「${t.title}」）原文未明确负责人，保留为空待人工补充`);
        }

        const baseTask = {
          id: t.id,
          title: t.title.trim(),
          owner,
          dueDate,
          priority,
          evidence: authoritativeEvidence,
          status,
          conflictNote,
          conflictTypes: status === 'conflict' ? conflictTypes : [],
          noDueDateConfirmed: false,
          ownerUnassignedConfirmed: false
        };
        return {
          ...baseTask,
          aiProposal: buildAiProposal({
            task: baseTask,
            rawText,
            llmProposal: t.aiProposal && typeof t.aiProposal === 'object' ? t.aiProposal : null
          })
        };
      });

      requiresHumanReview = reviewReasons.length > 0;
      finalStatus = requiresHumanReview ? 'needs_review' : 'completed';
      const proposalCount = finalTasks.filter((t) => Boolean(t.aiProposal)).length;

      trace.push({
        node: 'node5_human_routing',
        label: '分支路由节点5：完整性校验与 AI 拍板建议生成',
        type: 'decision',
        status: requiresHumanReview ? 'warning' : 'success',
        durationMs: Date.now() - routeStart,
        summary: requiresHumanReview
          ? `发现 ${reviewReasons.length} 项待拍板项（已自动生成 ${proposalCount} 项 AI 决策建议，支持一键拍板，无需手填）`
          : '全部任务负责人、截止日期与原文证据核验通过，可直接归档使用',
        detail: { finalStatus, reviewReasons, proposalCount }
      });
    }

    return this.finalizeAndPersist({
      runId,
      title,
      rawText,
      simulate,
      activeEngine,
      activeModel,
      persist,
      finalStatus,
      requiresHumanReview,
      reviewReasons,
      errorMessage,
      finalTasks,
      trace,
      metrics,
      firstPassFormatChecks,
      firstPassFormatSuccess,
      runStart,
      evidenceMatchCount: validation?.valid ? validation.evidenceMatchCount : 0,
      totalTaskCount: validation?.valid ? validation.totalTaskCount : finalTasks.length
    });
  }

  finalizeAndPersist({
    runId,
    title,
    rawText,
    simulate,
    activeEngine,
    activeModel,
    persist,
    finalStatus,
    requiresHumanReview,
    reviewReasons,
    errorMessage,
    finalTasks,
    trace,
    metrics,
    firstPassFormatChecks,
    firstPassFormatSuccess,
    runStart,
    evidenceMatchCount = 0,
    totalTaskCount = 0
  }) {
    const persistStart = Date.now();
    if (finalTasks.length === 0) {
      metrics.evidenceMatchRate = null;
    } else {
      const matchedEvidence =
        totalTaskCount > 0 && finalStatus !== 'manual_fallback'
          ? evidenceMatchCount
          : finalTasks.filter((t) => evidenceExistsInSource(t.evidence, rawText)).length;
      metrics.evidenceMatchRate = Number((matchedEvidence / finalTasks.length).toFixed(4));
    }

    metrics.firstPassFormatRate =
      firstPassFormatChecks > 0 ? Number((firstPassFormatSuccess / firstPassFormatChecks).toFixed(4)) : 0;
    metrics.totalDurationMs = Math.max(1, Date.now() - runStart);

    const now = new Date().toISOString();
    const evText =
      metrics.evidenceMatchRate === null
        ? '无待办项'
        : `${(metrics.evidenceMatchRate * 100).toFixed(0)}%`;

    trace.push({
      node: 'node6_persist_metrics',
      label: '持久化与指标节点6：落库与成本统计',
      type: 'storage',
      status: 'success',
      durationMs: Math.max(1, Date.now() - persistStart),
      summary: `${persist ? '已保存至 data/runs.json' : '内存模式'}（引擎 ${activeEngine}/${activeModel}，证据匹配率 ${evText}，调用 ${metrics.llmCallCount} 次）`,
      detail: { metrics }
    });

    const record = {
      id: runId,
      title: (title || '').trim() || `组会纪要分析 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
      rawText,
      mode: activeEngine,
      model: activeModel,
      simulationFlags: simulate,
      status: finalStatus,
      requiresHumanReview,
      reviewReasons,
      errorMessage,
      tasks: finalTasks,
      trace,
      metrics,
      createdAt: now,
      updatedAt: now
    };

    return persist ? this.runStore.saveRun(record) : record;
  }
}
