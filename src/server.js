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
import { detectEvidenceConflicts } from './workflow/textRules.js';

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

function resolvePreviousConflictTypes(prevTask) {
  if (!prevTask) return [];
  if (Array.isArray(prevTask.conflictTypes) && prevTask.conflictTypes.length > 0) {
    return [...prevTask.conflictTypes];
  }
  const hasConflict = prevTask.status === 'conflict' || Boolean(prevTask.conflictNote);
  if (!hasConflict) return [];
  const inferred = detectEvidenceConflicts(prevTask.evidence || '').conflictTypes;
  if (inferred.length > 0) return inferred;
  const fallback = [];
  if (!prevTask.owner) fallback.push('owner');
  if (!prevTask.dueDate) fallback.push('dueDate');
  return fallback;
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
          timeoutMs: activeEngine === 'local-llm' ? config.localLlmTimeoutMs : config.llmTimeoutMs
        });
      }

      // API 2: 本地大模型状态、启动与停止控制
      if (req.method === 'GET' && pathname === '/api/local-llm/status') {
        const status = await localLlmManager.getStatus();
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && pathname === '/api/local-llm/start') {
        const body = await readJsonBody(req);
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

      // API 6: 导出任务清单（Markdown / CSV）
      const exportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
      if (req.method === 'GET' && exportMatch) {
        const runId = decodeURIComponent(exportMatch[1]);
        const record = runStore.getRun(runId);
        if (!record) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的分析记录' });
        }
        const format = (url.searchParams.get('format') || 'md').toLowerCase();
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

      // API 7: 人工确认并保存补充/裁决后的任务（逐项校验冲突是否已真实解决）
      const confirmMatch = pathname.match(/^\/api\/runs\/([^/]+)\/confirm$/);
      if (req.method === 'PATCH' && confirmMatch) {
        const runId = decodeURIComponent(confirmMatch[1]);
        const body = await readJsonBody(req);
        if (!Array.isArray(body.tasks)) {
          return sendJson(res, 400, { error: 'BAD_REQUEST', message: 'tasks 必须为数组' });
        }

        const updated = runStore.updateRun(runId, (existing) => {
          const prevMap = new Map((existing.tasks || []).map((t) => [t.id, t]));
          const reviewReasons = [];

          const normalizedTasks = body.tasks.map((t, idx) => {
            const id = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `task-${idx + 1}`;
            const prevTask = prevMap.get(id) || null;
            const title = String(t.title || '').trim() || '未命名任务';
            const owner = typeof t.owner === 'string' && t.owner.trim() ? t.owner.trim() : null;
            const dueDate = typeof t.dueDate === 'string' && t.dueDate.trim() ? t.dueDate.trim() : null;
            const noDueDateConfirmed = Boolean(t.noDueDateConfirmed) && !dueDate;
            const evidence = String(t.evidence ?? prevTask?.evidence ?? '').trim();

            const prevConflictTypes = resolvePreviousConflictTypes(prevTask);
            const remainingConflictTypes = [];

            if (prevConflictTypes.includes('owner') && !owner) {
              remainingConflictTypes.push('owner');
            }
            if (prevConflictTypes.includes('dueDate') && !dueDate && !noDueDateConfirmed) {
              remainingConflictTypes.push('dueDate');
            }

            // 未裁决冲突不得被静默标为完成
            if (remainingConflictTypes.length > 0) {
              const reasonParts = [];
              if (remainingConflictTypes.includes('owner')) {
                reasonParts.push('负责人冲突尚未指定最终负责人');
              }
              if (remainingConflictTypes.includes('dueDate')) {
                reasonParts.push('截止日期冲突尚未裁决（请填写最终日期或勾选「暂不设截止日」）');
              }
              reviewReasons.push(`${id}（「${title}」）${reasonParts.join('，且')}`);

              return {
                id,
                title,
                owner,
                dueDate,
                priority: 'P0',
                evidence,
                status: 'conflict',
                conflictNote: prevTask?.conflictNote || t.conflictNote || '存在未裁决的信息冲突',
                conflictTypes: remainingConflictTypes,
                noDueDateConfirmed: false
              };
            }

            if (!owner) {
              reviewReasons.push(`${id}（「${title}」）仍未填写负责人`);
              return {
                id,
                title,
                owner: null,
                dueDate,
                priority: ['P0', 'P1', 'P2'].includes(t.priority) ? t.priority : 'P1',
                evidence,
                status: 'needs_owner',
                conflictNote: null,
                conflictTypes: [],
                noDueDateConfirmed
              };
            }

            return {
              id,
              title,
              owner,
              dueDate,
              priority: ['P0', 'P1', 'P2'].includes(t.priority) ? t.priority : 'P1',
              evidence,
              status: 'manual_confirmed',
              conflictNote: null,
              conflictTypes: [],
              noDueDateConfirmed
            };
          });

          const now = new Date().toISOString();
          const note = (body.reviewerNote || '').trim();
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
          return sendJson(res, 404, { error: 'NOT_FOUND', message: '未找到对应的分析记录' });
        }
        return sendJson(res, 200, updated);
      }

      // API 8: 查询或删除单条记录
      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (runDetailMatch) {
        const runId = decodeURIComponent(runDetailMatch[1]);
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
