import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from './config.js';
import { RunStore } from './storage/runStore.js';
import { LocalLlmManager } from './workflow/localLlmManager.js';
import { MeetingWorkflowOrchestrator } from './workflow/orchestrator.js';
import { exportRunToMarkdown, exportRunToCsv } from './workflow/exporter.js';
import { getPromptCatalog } from './prompts/meetingPrompts.js';
import { detectEvidenceConflicts, buildAiProposal } from './workflow/textRules.js';
import { evidenceExistsInSource } from './workflow/validator.js';
import {
  ALLOWED_PROGRESS,
  normalizeProgress,
  isReservedOwnerName,
  parseBoardQueryFilters,
  aggregateBoardData,
  exportBoardToMarkdown,
  exportBoardToCsv
} from './workflow/boardAggregator.js';

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function safeDecodePathParam(raw, paramName = 'id') {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error(`URL 路径参数 ${paramName} 包含非法百分号编码`), {
      statusCode: 400
    });
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      raw += chunk.toString('utf-8');
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function resolveOriginalConflictTypes(prevTask) {
  if (!prevTask) return [];
  const types = new Set();
  if (Array.isArray(prevTask.originalConflictTypes)) {
    for (const ct of prevTask.originalConflictTypes) types.add(ct);
  }
  if (Array.isArray(prevTask.conflictTypes)) {
    for (const ct of prevTask.conflictTypes) types.add(ct);
  }
  // CR04: 始终结合可信原文证据重新推导原始冲突维度，确保撤销「暂不设截止日」后能恢复日期冲突
  const fromEvidence = detectEvidenceConflicts(prevTask.evidence || '').conflictTypes;
  for (const ct of fromEvidence) types.add(ct);

  if (types.size === 0 && (prevTask.status === 'conflict' || Boolean(prevTask.conflictNote))) {
    if (!prevTask.owner && !prevTask.ownerUnassignedConfirmed) types.add('owner');
    if (!prevTask.dueDate && !prevTask.noDueDateConfirmed) types.add('dueDate');
  }
  return [...types];
}

export function createAppServer(customConfig = null) {
  const config = customConfig || getConfig();
  const runStore = new RunStore(config.runsFile);
  const localLlmManager = new LocalLlmManager(config);
  const orchestrator = new MeetingWorkflowOrchestrator(config, runStore, localLlmManager);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      // API 1: 健康检查与运行模式
      if (req.method === 'GET' && pathname === '/api/health') {
        const localStatus = await localLlmManager.getStatus();
        const activeEngine = localStatus.ready
          ? 'local-llm'
          : config.llmApiKey
            ? 'live-llm'
            : 'demo-mock';
        const activeModel =
          activeEngine === 'local-llm'
            ? localStatus.modelName
            : activeEngine === 'live-llm'
              ? config.llmModel
              : 'demo-mock-v1';

        return sendJson(res, 200, {
          ok: true,
          mode: activeEngine,
          model: activeModel,
          cloudConfigured: Boolean(config.llmApiKey),
          localLlm: localStatus,
          maxRepairAttempts: config.maxRepairAttempts,
          maxTimeoutRetries: config.maxTimeoutRetries,
          timeoutMs: activeEngine === 'local-llm' ? config.localLlmTimeoutMs : config.llmTimeoutMs,
          localTimeoutMs: config.localLlmTimeoutMs,
          cloudTimeoutMs: config.llmTimeoutMs
        });
      }

      // API 2: 本地大模型状态、启动与停止控制
      if (req.method === 'GET' && pathname === '/api/local-llm/status') {
        const status = await localLlmManager.getStatus();
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && pathname === '/api/local-llm/start') {
        const body = await readJsonBody(req);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: '请求体必须为 JSON 对象' });
        }
        try {
          const status = await localLlmManager.start({
            modelName: body.modelName || null,
            gpuLayers: body.gpuLayers ?? null
          });
          return sendJson(res, 200, status);
        } catch (err) {
          return sendJson(res, 500, {
            error: 'LOCAL_LLM_START_FAILED',
            message: err.message,
            status: await localLlmManager.getStatus()
          });
        }
      }

      if (req.method === 'POST' && pathname === '/api/local-llm/stop') {
        localLlmManager.stop();
        const status = await localLlmManager.getStatus();
        return sendJson(res, 200, status);
      }

      // API 3: 业务提示词目录
      if (req.method === 'GET' && pathname === '/api/prompts') {
        return sendJson(res, 200, { prompts: getPromptCatalog() });
      }

      // API 4: 执行 6 节点会议纪要分析工作流
      if (req.method === 'POST' && pathname === '/api/analyze') {
        const body = await readJsonBody(req);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: '请求体必须为 JSON 对象' });
        }
        if (typeof body.rawText !== 'string' || !body.rawText.trim()) {
          return sendJson(res, 400, {
            error: 'BAD_REQUEST',
            message: '请提供非空的会议纪要原文（rawText）'
          });
        }
        if (body.rawText.length > 10000) {
          return sendJson(res, 400, {
            error: 'BAD_REQUEST',
            message: '会议纪要长度不能超过 10000 字符'
          });
        }

        const record = await orchestrator.run({
          title: body.title,
          rawText: body.rawText.trim(),
          simulate: body.simulate || {},
          engine: body.engine || 'auto'
        });
        return sendJson(res, 200, record);
      }

      // API 5: 获取历史记录列表（支持 ?status= 过滤）
      if (req.method === 'GET' && pathname === '/api/runs') {
        const statusFilter = url.searchParams.get('status');
        let runs = runStore.listRuns();
        if (statusFilter && statusFilter !== 'all') {
          runs = runs.filter((r) => r.status === statusFilter);
        }
        return sendJson(res, 200, { runs });
      }

      // API 5B: 跨周例会任务看板聚合查询（R11 严格参数校验）
      if (req.method === 'GET' && pathname === '/api/board') {
        const parsed = parseBoardQueryFilters(url.searchParams);
        if (!parsed.ok) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: parsed.error, field: parsed.field });
        }
        const board = aggregateBoardData(runStore.listRuns(), parsed.filters);
        return sendJson(res, 200, board);
      }

      // API 5C: 跨周看板按当前筛选条件导出 Markdown / CSV（R11 严格参数与格式校验）
      if (req.method === 'GET' && pathname === '/api/board/export') {
        const parsed = parseBoardQueryFilters(url.searchParams, { requireFormat: true });
        if (!parsed.ok) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: parsed.error, field: parsed.field });
        }
        const board = aggregateBoardData(runStore.listRuns(), parsed.filters);
        if (parsed.format === 'csv') {
          const csv = exportBoardToCsv(board);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="lab-minutes-board.csv"',
            'Content-Length': Buffer.byteLength(csv)
          });
          res.end(csv);
          return;
        }
        const md = exportBoardToMarkdown(board, parsed.filters);
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="lab-minutes-board.md"',
          'Content-Length': Buffer.byteLength(md)
        });
        res.end(md);
        return;
      }

      // API 5D: 看板内单任务进度流转与快速认领/改派（R10/R12 安全解码、对象校验与保留字拦截）
      const taskProgressMatch = pathname.match(/^\/api\/runs\/([^/]+)\/tasks\/([^/]+)\/progress$/);
      if (req.method === 'PATCH' && taskProgressMatch) {
        const runId = safeDecodePathParam(taskProgressMatch[1], 'runId').trim();
        const taskId = safeDecodePathParam(taskProgressMatch[2], 'taskId').trim();
        if (!runId || !taskId) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: 'runId 与 taskId 不能为空' });
        }

        const body = await readJsonBody(req);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: '请求体必须为非空 JSON 对象' });
        }

        const hasProgressField = body.progress !== undefined;
        const hasOwnerField = body.owner !== undefined;
        if (!hasProgressField && !hasOwnerField) {
          return sendJson(res, 400, {
            error: 'BAD_REQUEST',
            message: '请提供要更新的 progress 或 owner 字段'
          });
        }

        if (hasProgressField && (typeof body.progress !== 'string' || !ALLOWED_PROGRESS.has(body.progress))) {
          return sendJson(res, 400, {
            error: 'BAD_REQUEST',
            message: 'progress 仅允许 todo / in_progress / done',
            field: 'progress'
          });
        }

        if (hasOwnerField) {
          if (body.owner !== null && typeof body.owner !== 'string') {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: 'owner 必须为字符串或 null',
              field: 'owner'
            });
          }
          if (typeof body.owner === 'string' && isReservedOwnerName(body.owner)) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `负责人姓名不能使用系统保留标识「${body.owner.trim()}」`,
              field: 'owner'
            });
          }
        }

        const existingRecord = runStore.getRun(runId);
        if (!existingRecord) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的会议记录' });
        }
        if (existingRecord.status !== 'completed') {
          return sendJson(res, 400, {
            error: 'BAD_REQUEST',
            message: '该会议尚未完成拍板归档，请先前往核验工作台完成拍板后再流转进度或认领任务'
          });
        }

        const targetExists = (existingRecord.tasks || []).some((t) => String(t.id || '').trim() === taskId);
        if (!targetExists) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '未在该会议中找到对应的任务项' });
        }

        const previousUpdatedAt = existingRecord.updatedAt || null;
        let updatedTaskSnapshot = null;
        const now = new Date().toISOString();
        const updatedRecord = runStore.updateRun(runId, (existing) => {
          const nextTasks = (existing.tasks || []).map((t) => {
            if (String(t.id || '').trim() !== taskId) return t;
            const next = { ...t };
            if (hasProgressField) {
              next.progress = body.progress;
              next.progressUpdatedAt = now;
            }
            if (hasOwnerField) {
              const normOwner = typeof body.owner === 'string' && body.owner.trim() ? body.owner.trim() : null;
              if (normOwner) {
                next.owner = normOwner;
                next.ownerUnassignedConfirmed = false;
                if (Array.isArray(next.conflictTypes)) {
                  next.conflictTypes = next.conflictTypes.filter((c) => c !== 'owner');
                }
                if (next.status === 'needs_owner') {
                  next.status = 'manual_confirmed';
                  next.aiProposal = null;
                }
              } else {
                // 在看板内明确退回待认领时，维持已拍板暂不指派状态（避免把已归档会议静默打回异常）
                next.owner = null;
                next.ownerUnassignedConfirmed = true;
              }
            }
            updatedTaskSnapshot = next;
            return next;
          });
          return {
            ...existing,
            tasks: nextTasks,
            updatedAt: now
          };
        });

        if (!updatedRecord || !updatedTaskSnapshot) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '记录在更新前已被删除' });
        }

        // R01-R03: 返回 previousUpdatedAt 与完整最新 run，避免多窗口同会议并发改不同任务时版本号错推
        return sendJson(res, 200, {
          ok: true,
          runId,
          task: updatedTaskSnapshot,
          run: updatedRecord,
          previousUpdatedAt,
          updatedAt: now
        });
      }

      // API 6: 导出任务清单（Markdown / CSV）
      const exportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
      if (req.method === 'GET' && exportMatch) {
        const runId = safeDecodePathParam(exportMatch[1], 'id');
        const record = runStore.getRun(runId);
        if (!record) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的分析记录' });
        }
        const format = (url.searchParams.get('format') || 'md').toLowerCase();
        if (format !== 'md' && format !== 'csv') {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: `不支持的导出格式「${format}」，仅允许 md 或 csv` });
        }
        if (format === 'csv') {
          const csv = exportRunToCsv(record);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${runId}.csv"`,
            'Content-Length': Buffer.byteLength(csv)
          });
          res.end(csv);
          return;
        }
        const md = exportRunToMarkdown(record);
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${runId}.md"`,
          'Content-Length': Buffer.byteLength(md)
        });
        res.end(md);
        return;
      }

      // API 7: 人工确认并保存补充/裁决后的任务（R01/R03/R08/R09/R10/R12/CR04/CR08）
      const confirmMatch = pathname.match(/^\/api\/runs\/([^/]+)\/confirm$/);
      if (req.method === 'PATCH' && confirmMatch) {
        const runId = safeDecodePathParam(confirmMatch[1], 'id');
        // CR08 & R10: 先读取并校验 JSON 对象体，再获取最新记录
        const body = await readJsonBody(req);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: '请求体必须为非空 JSON 对象' });
        }
        if (!Array.isArray(body.tasks)) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: 'tasks 必须为数组', field: 'tasks' });
        }

        const existingRecord = runStore.getRun(runId);
        if (!existingRecord) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的分析记录' });
        }

        // R01: 乐观并发版本校验，防止工作台旧副本静默覆盖看板刚完成的认领或进度变更
        if (
          typeof body.baseUpdatedAt === 'string' &&
          body.baseUpdatedAt.trim() &&
          existingRecord.updatedAt &&
          body.baseUpdatedAt.trim() !== existingRecord.updatedAt
        ) {
          return sendJson(res, 409, {
            error: 'VERSION_CONFLICT',
            message: '该会议记录已在跨周看板或其他窗口被更新（例如任务已被认领或推进），请刷新最新记录后再保存，以免覆盖最新变更',
            latestRecord: existingRecord
          });
        }

        const prevMap = new Map(
          (existingRecord.tasks || []).map((t) => [String(t.id || '').trim(), t])
        );
        const seenIds = new Set();
        const allowedPriorities = new Set(['P0', 'P1', 'P2']);

        // 第一阶段：严格预校验每一行，失败即返回精确行号与字段，不污染存储
        for (let idx = 0; idx < body.tasks.length; idx += 1) {
          const rowNum = idx + 1;
          const t = body.tasks[idx];
          if (!t || typeof t !== 'object' || Array.isArray(t)) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行任务格式错误：必须为对象`,
              rowIndex: idx,
              field: 'tasks'
            });
          }

          const normId = typeof t.id === 'string' ? t.id.trim() : '';
          if (!normId) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行缺少有效的任务 ID`,
              rowIndex: idx,
              field: 'id'
            });
          }
          if (seenIds.has(normId)) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行任务 ID「${normId}」重复，请保持任务 ID 唯一`,
              rowIndex: idx,
              field: 'id'
            });
          }
          seenIds.add(normId);

          if (typeof t.title !== 'string' || !t.title.trim()) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行任务描述（title）不能为空`,
              rowIndex: idx,
              field: 'title'
            });
          }

          if (t.owner !== undefined && t.owner !== null && typeof t.owner !== 'string') {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行负责人（owner）必须为字符串或 null`,
              rowIndex: idx,
              field: 'owner'
            });
          }

          if (t.dueDate !== undefined && t.dueDate !== null && typeof t.dueDate !== 'string') {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行截止日期（dueDate）必须为字符串或 null`,
              rowIndex: idx,
              field: 'dueDate'
            });
          }

          if (t.priority !== undefined && t.priority !== null && !allowedPriorities.has(t.priority)) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行优先级（priority）仅允许 P0 / P1 / P2`,
              rowIndex: idx,
              field: 'priority'
            });
          }

          // R09: 严格校验布尔类型与日期/负责人互斥
          if (t.noDueDateConfirmed !== undefined && typeof t.noDueDateConfirmed !== 'boolean') {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行无截止日裁决（noDueDateConfirmed）必须为布尔值 true 或 false`,
              rowIndex: idx,
              field: 'noDueDateConfirmed'
            });
          }

          if (t.ownerUnassignedConfirmed !== undefined && typeof t.ownerUnassignedConfirmed !== 'boolean') {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行暂不指派裁决（ownerUnassignedConfirmed）必须为布尔值 true 或 false`,
              rowIndex: idx,
              field: 'ownerUnassignedConfirmed'
            });
          }

          const normOwner = typeof t.owner === 'string' && t.owner.trim() ? t.owner.trim() : null;
          if (normOwner && isReservedOwnerName(normOwner)) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行负责人姓名不能使用系统保留标识「${normOwner}」`,
              rowIndex: idx,
              field: 'owner'
            });
          }
          if (t.ownerUnassignedConfirmed === true && normOwner !== null) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行同时填写了负责人「${normOwner}」与「暂不指派」，请二选一`,
              rowIndex: idx,
              field: 'owner'
            });
          }

          const normDue = typeof t.dueDate === 'string' && t.dueDate.trim() ? t.dueDate.trim() : null;
          if (t.noDueDateConfirmed === true && normDue !== null) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行同时填写了截止日期「${normDue}」与「暂不设截止日」，请二选一`,
              rowIndex: idx,
              field: 'dueDate'
            });
          }

          // R08: 校验原文证据可信性（已有任务继承权威证据，禁止伪造；新增任务允许空或必须精确命中原文）
          if (t.evidence !== undefined && t.evidence !== null && typeof t.evidence !== 'string') {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行原文证据（evidence）必须为字符串`,
              rowIndex: idx,
              field: 'evidence'
            });
          }

          const prevTask = prevMap.get(normId) || null;
          const submittedEv = typeof t.evidence === 'string' ? t.evidence.trim() : '';
          if (prevTask) {
            const trustedEv = String(prevTask.evidence || '').trim();
            if (trustedEv && submittedEv && submittedEv !== trustedEv) {
              return sendJson(res, 400, {
                error: 'BAD_REQUEST',
                message: `第 ${rowNum} 行禁止篡改既有任务的权威原文证据`,
                rowIndex: idx,
                field: 'evidence'
              });
            }
            if (!trustedEv && submittedEv && !evidenceExistsInSource(submittedEv, existingRecord.rawText)) {
              return sendJson(res, 400, {
                error: 'BAD_REQUEST',
                message: `第 ${rowNum} 行绑定的原文证据未在会议原文中找到精确匹配`,
                rowIndex: idx,
                field: 'evidence'
              });
            }
          } else if (submittedEv && !evidenceExistsInSource(submittedEv, existingRecord.rawText)) {
            return sendJson(res, 400, {
              error: 'BAD_REQUEST',
              message: `第 ${rowNum} 行新增任务的原文证据未在会议原文中找到精确匹配`,
              rowIndex: idx,
              field: 'evidence'
            });
          }
        }

        // 第二阶段：应用更新，逐项独立持久化冲突维度与无截止日裁决（R03）
        const updated = runStore.updateRun(runId, (existing) => {
          const curPrevMap = new Map(
            (existing.tasks || []).map((t) => [String(t.id || '').trim(), t])
          );
          const reviewReasons = [];

          const normalizedTasks = body.tasks.map((t) => {
            const id = t.id.trim();
            const prevTask = curPrevMap.get(id) || null;
            const title = t.title.trim();
            const owner = typeof t.owner === 'string' && t.owner.trim() ? t.owner.trim() : null;
            const dueDate = typeof t.dueDate === 'string' && t.dueDate.trim() ? t.dueDate.trim() : null;

            // R03: 独立计算并持久化 noDueDateConfirmed 与 ownerUnassignedConfirmed
            let noDueDateConfirmed = false;
            if (dueDate !== null) {
              noDueDateConfirmed = false;
            } else if (t.noDueDateConfirmed === true) {
              noDueDateConfirmed = true;
            } else if (t.noDueDateConfirmed === false) {
              noDueDateConfirmed = false;
            } else {
              noDueDateConfirmed = Boolean(prevTask?.noDueDateConfirmed);
            }

            let ownerUnassignedConfirmed = false;
            if (owner !== null) {
              ownerUnassignedConfirmed = false;
            } else if (t.ownerUnassignedConfirmed === true) {
              ownerUnassignedConfirmed = true;
            } else if (t.ownerUnassignedConfirmed === false) {
              ownerUnassignedConfirmed = false;
            } else {
              ownerUnassignedConfirmed = Boolean(prevTask?.ownerUnassignedConfirmed);
            }

            const trustedPrevEv = prevTask ? String(prevTask.evidence || '').trim() : '';
            const submittedEv = typeof t.evidence === 'string' ? t.evidence.trim() : '';
            const evidence = trustedPrevEv || submittedEv;

            const originalConflictTypes = resolveOriginalConflictTypes(prevTask);
            const originalConflictNote =
              prevTask?.originalConflictNote ||
              prevTask?.conflictNote ||
              (originalConflictTypes.length > 0
                ? `原文存在未裁决的${originalConflictTypes.map((c) => (c === 'owner' ? '负责人' : '截止日期')).join('与')}冲突：${evidence}`
                : null);

            const remainingConflictTypes = [];
            if (originalConflictTypes.includes('owner') && !owner && !ownerUnassignedConfirmed) {
              remainingConflictTypes.push('owner');
            }
            if (originalConflictTypes.includes('dueDate') && !dueDate && !noDueDateConfirmed) {
              remainingConflictTypes.push('dueDate');
            }

            const preservedProgress = normalizeProgress(prevTask?.progress);
            const preservedProgressUpdatedAt = prevTask?.progressUpdatedAt || null;

            if (remainingConflictTypes.length > 0) {
              const reasonParts = [];
              if (remainingConflictTypes.includes('owner')) {
                reasonParts.push('负责人冲突尚未拍板（请点选负责人或选择「暂不指派」）');
              }
              if (remainingConflictTypes.includes('dueDate')) {
                reasonParts.push('截止日期冲突尚未拍板（请点选最终日期或选择「暂不设截止日」）');
              }
              reviewReasons.push(`${id}（「${title}」）${reasonParts.join('，且')}`);

              const pendingConflictTask = {
                id,
                title,
                owner,
                dueDate,
                priority: 'P0',
                evidence,
                status: 'conflict',
                conflictNote: originalConflictNote || t.conflictNote || '存在未裁决的信息冲突',
                originalConflictNote,
                conflictTypes: remainingConflictTypes,
                originalConflictTypes,
                noDueDateConfirmed,
                ownerUnassignedConfirmed,
                progress: preservedProgress,
                progressUpdatedAt: preservedProgressUpdatedAt
              };
              return {
                ...pendingConflictTask,
                aiProposal: buildAiProposal({
                  task: pendingConflictTask,
                  rawText: existing.rawText,
                  llmProposal: prevTask?.aiProposal || null
                })
              };
            }

            if (!owner && !ownerUnassignedConfirmed) {
              reviewReasons.push(`${id}（「${title}」）尚未拍板负责人（可点选参会人或选择「暂不指派」）`);
              const pendingOwnerTask = {
                id,
                title,
                owner: null,
                dueDate,
                priority: allowedPriorities.has(t.priority) ? t.priority : 'P1',
                evidence,
                status: 'needs_owner',
                conflictNote: null,
                originalConflictNote,
                conflictTypes: [],
                originalConflictTypes,
                noDueDateConfirmed,
                ownerUnassignedConfirmed: false,
                progress: preservedProgress,
                progressUpdatedAt: preservedProgressUpdatedAt
              };
              return {
                ...pendingOwnerTask,
                aiProposal: buildAiProposal({
                  task: pendingOwnerTask,
                  rawText: existing.rawText,
                  llmProposal: prevTask?.aiProposal || null
                })
              };
            }

            return {
              id,
              title,
              owner,
              dueDate,
              priority: allowedPriorities.has(t.priority) ? t.priority : 'P1',
              evidence,
              status: 'manual_confirmed',
              conflictNote: null,
              originalConflictNote,
              conflictTypes: [],
              originalConflictTypes,
              noDueDateConfirmed,
              ownerUnassignedConfirmed,
              progress: preservedProgress,
              progressUpdatedAt: preservedProgressUpdatedAt,
              aiProposal: null
            };
          });

          const now = new Date().toISOString();
          const note = typeof body.reviewerNote === 'string' ? body.reviewerNote.trim() : '';
          const nextStatus =
            normalizedTasks.length === 0
              ? 'no_tasks'
              : reviewReasons.length === 0
                ? 'completed'
                : 'needs_review';

          return {
            ...existing,
            tasks: normalizedTasks,
            status: nextStatus,
            requiresHumanReview: reviewReasons.length > 0,
            reviewReasons,
            errorMessage: null,
            updatedAt: now,
            trace: [
              ...existing.trace,
              {
                node: 'human_confirmation',
                label: '人工确认与保存',
                type: 'human',
                status: reviewReasons.length === 0 ? 'success' : 'warning',
                durationMs: 0,
                summary:
                  reviewReasons.length === 0
                    ? note
                      ? `人工确认并完成 ${normalizedTasks.length} 项任务（备注：${note}）`
                      : `人工确认并保存了 ${normalizedTasks.length} 项任务`
                    : `已保存编辑，但仍有 ${reviewReasons.length} 项未完成裁决或缺少负责人`,
                detail: { confirmedTaskCount: normalizedTasks.length, remainingIssues: reviewReasons, reviewerNote: note || null }
              }
            ]
          };
        });

        if (!updated) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '分析记录在保存前已被删除' });
        }
        return sendJson(res, 200, updated);
      }

      // API 8: 查询或删除单条记录
      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (runDetailMatch) {
        const runId = safeDecodePathParam(runDetailMatch[1], 'id');
        if (req.method === 'GET') {
          const record = runStore.getRun(runId);
          if (!record) {
            return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的分析记录' });
          }
          return sendJson(res, 200, record);
        }
        if (req.method === 'DELETE') {
          const deleted = runStore.deleteRun(runId);
          if (!deleted) {
            return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的分析记录' });
          }
          return sendJson(res, 200, { deleted: true, id: runId });
        }
      }

      // 静态文件托管（前端页面）
      if (req.method === 'GET') {
        const safeRelPath = pathname === '/' ? '/index.html' : pathname;
        const resolved = path.resolve(config.publicDir, `.${safeRelPath}`);
        if (!resolved.startsWith(config.publicDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          fs.createReadStream(resolved).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: '接口或页面不存在' });
    } catch (err) {
      const code = err?.statusCode || 500;
      sendJson(res, code, {
        error: code === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR',
        message: err?.message || '服务器内部错误'
      });
    }
  });

  return { server, config, runStore, localLlmManager, orchestrator };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { server, config, localLlmManager } = createAppServer();
  server.listen(config.port, async () => {
    const localStatus = await localLlmManager.getStatus();
    console.log(`[LabMinutes AI] 服务已启动：http://localhost:${config.port}`);
    console.log(
      `[LabMinutes AI] 本地模型：${localStatus.modelName}（模型文件：${localStatus.modelExists ? `${localStatus.modelSizeGB} GB 已就绪` : '未找到'}，运行库：${localStatus.runtimeType}，状态：${localStatus.state}）`
    );
    if (process.argv.includes('--with-local-llm') && localStatus.binaryExists && localStatus.modelExists) {
      console.log('[LabMinutes AI] 正在自动拉起本机 Qwen3-8B 推理服务...');
      localLlmManager.start().then((st) => {
        console.log(`[LabMinutes AI] 本地大模型已就绪：${st.baseUrl}（设备：${st.device}）`);
      }).catch((e) => {
        console.error(`[LabMinutes AI] 自动启动本地大模型失败：${e.message}`);
      });
    }
  });
}
