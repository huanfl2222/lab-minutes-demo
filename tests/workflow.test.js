import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.js';
import { ROOT_DIR } from '../src/config.js';

function createTempServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-minutes-test-'));
  const customConfig = {
    port: 0,
    defaultEngine: 'demo-mock',
    llmApiKey: '',
    llmBaseUrl: 'https://api.openai.com/v1',
    llmModel: 'demo-mock-v1',
    llmTimeoutMs: 5000,
    localLlmPort: 18998,
    localLlmBaseUrl: 'http://127.0.0.1:18998/v1',
    localLlmModelsDir: path.join(ROOT_DIR, 'models'),
    localLlmModelPath: path.join(ROOT_DIR, 'models', 'Qwen3-8B-Q4_K_M.gguf'),
    localLlmModelName: 'Qwen3-8B-Q4_K_M',
    localLlmBinary: '',
    localLlmGpuLayers: 99,
    localLlmCtxSize: 4096,
    localLlmThreads: 4,
    localLlmTimeoutMs: 10000,
    localLlmEnableThinking: false,
    maxRepairAttempts: 1,
    maxTimeoutRetries: 1,
    mode: 'demo-mock',
    dataDir: tmpDir,
    runsFile: path.join(tmpDir, 'runs.json'),
    publicDir: path.join(ROOT_DIR, 'public')
  };
  const { server } = createAppServer(customConfig);
  return { server, tmpDir, runsFile: customConfig.runsFile };
}

async function withServer(fn) {
  const { server, tmpDir, runsFile } = createTempServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, runsFile });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('1. 正常输入：分工与日期完整，校验通过并持久化到 JSON', async () => {
  await withServer(async ({ baseUrl, runsFile }) => {
    const rawText = '小王负责在本周五前完成系统原型设计。小李负责下周一前整理用户访谈记录。陈同学周三前提交接口测试报告。';
    const res = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '正常输入测试', rawText, engine: 'demo-mock' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.status, 'completed');
    assert.equal(data.requiresHumanReview, false);
    assert.equal(data.tasks.length, 3);
    assert.equal(data.tasks[0].owner, '小王');
    assert.equal(data.tasks[0].dueDate, '本周五前');
    assert.equal(data.tasks[0].priority, 'P0');
    assert.equal(data.tasks[1].owner, '小李');
    assert.equal(data.tasks[1].dueDate, '下周一前');
    assert.equal(data.tasks[2].owner, '陈同学');
    assert.equal(data.tasks[2].dueDate, '周三前');
    assert.equal(data.metrics.evidenceMatchRate, 1);
    assert.equal(data.metrics.firstPassFormatRate, 1);

    const saved = JSON.parse(fs.readFileSync(runsFile, 'utf-8'));
    assert.equal(saved.runs.length, 1);
    assert.equal(saved.runs[0].id, data.id);
  });
});

test('2. 信息缺失（核心验收例）：未明确负责人必须保留为空，支持人工确认补全', async () => {
  await withServer(async ({ baseUrl }) => {
    const rawText = '周五前交原型。小林负责整理访谈记录。';
    const res = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '信息缺失测试', rawText, engine: 'demo-mock' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.status, 'needs_review');
    assert.equal(data.requiresHumanReview, true);
    assert.equal(data.tasks.length, 2);

    assert.equal(data.tasks[0].owner, null);
    assert.equal(data.tasks[0].dueDate, '周五前');
    assert.equal(data.tasks[0].status, 'needs_owner');

    assert.equal(data.tasks[1].owner, '小林');
    assert.equal(data.tasks[1].dueDate, null);
    assert.equal(data.tasks[1].status, 'verified');

    const patchedTasks = data.tasks.map((t, i) => (i === 0 ? { ...t, owner: '小赵', priority: 'P0' } : t));
    const confirmRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: patchedTasks, reviewerNote: '导师确认由小赵负责原型' })
    });
    assert.equal(confirmRes.status, 200);
    const confirmed = await confirmRes.json();
    assert.equal(confirmed.status, 'completed');
    assert.equal(confirmed.requiresHumanReview, false);
    assert.equal(confirmed.tasks[0].owner, '小赵');
    assert.equal(confirmed.tasks[0].priority, 'P0');
  });
});

test('3. 信息矛盾与未裁决保护（审阅问题 #1）：未裁决日期冲突保存后仍保持冲突，裁决后才完成', async () => {
  await withServer(async ({ baseUrl }) => {
    const rawText = '小王负责周五前交原型。原型截止时间改为周一。';
    const res = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '日期冲突测试', rawText, engine: 'demo-mock' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.status, 'needs_review');
    assert.equal(data.tasks.length, 1);
    assert.equal(data.tasks[0].owner, '小王');
    assert.equal(data.tasks[0].dueDate, null);
    assert.equal(data.tasks[0].status, 'conflict');
    assert.equal(data.tasks[0].priority, 'P0');
    assert.deepEqual(data.tasks[0].conflictTypes, ['dueDate']);

    // 反例验证：新增另一条任务并原样提交，不解决原日期冲突 -> 原冲突必须继续保留，不能标为 completed
    const withNewRow = [
      ...data.tasks,
      { id: 'task-manual-2', title: '补充测试', owner: '小李', dueDate: null, priority: 'P2', evidence: '' }
    ];
    const stillConflict = await (
      await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: withNewRow })
      })
    ).json();

    assert.equal(stillConflict.status, 'needs_review');
    assert.equal(stillConflict.requiresHumanReview, true);
    assert.equal(stillConflict.tasks[0].status, 'conflict');
    assert.ok(stillConflict.tasks[0].conflictNote);
    assert.deepEqual(stillConflict.tasks[0].conflictTypes, ['dueDate']);

    // 刷新（重新读取）后原冲突依然可见
    const reloaded = await (await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}`)).json();
    assert.equal(reloaded.status, 'needs_review');
    assert.equal(reloaded.tasks[0].status, 'conflict');

    // 裁决路径 A：明确选择「暂不设截止日」 -> 允许转为 completed，且导出同步体现
    const resolvedNoDue = await (
      await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: reloaded.tasks.map((t, i) => (i === 0 ? { ...t, noDueDateConfirmed: true } : t))
        })
      })
    ).json();
    assert.equal(resolvedNoDue.status, 'completed');
    assert.equal(resolvedNoDue.tasks[0].status, 'manual_confirmed');
    assert.equal(resolvedNoDue.tasks[0].noDueDateConfirmed, true);

    const mdNoDue = await (await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}/export?format=md`)).text();
    assert.ok(mdNoDue.includes('暂不设截止日'));

    // 裁决路径 B：填写具体日期「周一」 -> 历史与导出均一致
    const resolvedWithDate = await (
      await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: resolvedNoDue.tasks.map((t, i) => (i === 0 ? { ...t, dueDate: '周一', noDueDateConfirmed: false } : t))
        })
      })
    ).json();
    assert.equal(resolvedWithDate.status, 'completed');
    assert.equal(resolvedWithDate.tasks[0].dueDate, '周一');

    const mdFinal = await (await fetch(`${baseUrl}/api/runs/${encodeURIComponent(data.id)}/export?format=md`)).text();
    assert.ok(mdFinal.includes('周一'));
  });
});

test('4A. 异常输出（字段改名 assignee）：程序拦截并触发单次修正恢复 owner 契约', async () => {
  await withServer(async ({ baseUrl }) => {
    const rawText = '周五前交原型。小林负责整理访谈记录。';
    const data = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '字段改名拦截测试',
          rawText,
          engine: 'demo-mock',
          simulate: { invalidFormatOnce: true }
        })
      })
    ).json();

    assert.equal(data.metrics.repairAttempts, 1);
    assert.ok(data.metrics.firstPassFormatRate < 1);
    assert.equal(data.tasks[0].owner, null);
    assert.equal(data.tasks[1].owner, '小林');
    assert.ok(data.trace.some((step) => step.node === 'node3_program_validator' && step.summary.includes('assignee')));
    assert.ok(data.trace.some((step) => step.node === 'node4_repair' && step.status === 'success'));
  });
});

test('4B. 异常输出（审阅问题 #2）：漏项+串用全文证据、空数组、无依据日期均被程序校验拦截', async () => {
  await withServer(async ({ baseUrl }) => {
    const rawText = '周五前交原型。小林负责整理访谈记录。';

    // 场景 1：节点二漏掉 task-2，把全文拼进 task-1 并将负责人填成小林
    const dropRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '漏项串用证据拦截',
          rawText,
          engine: 'demo-mock',
          simulate: { dropTaskAndStitchOnce: true }
        })
      })
    ).json();
    assert.equal(dropRes.metrics.repairAttempts, 1);
    assert.equal(dropRes.tasks.length, 2);
    assert.equal(dropRes.tasks[0].owner, null);
    assert.equal(dropRes.tasks[1].owner, '小林');
    assert.ok(dropRes.trace.some((s) => s.node === 'node3_program_validator' && s.summary.includes('遗漏')));
    assert.ok(dropRes.trace.some((s) => s.node === 'node3_program_validator' && s.summary.includes('超出了节点一锁定')));

    // 场景 2：节点二返回空数组 []
    const emptyRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '节点二空数组拦截',
          rawText,
          engine: 'demo-mock',
          simulate: { emptyTasksOnce: true }
        })
      })
    ).json();
    assert.equal(emptyRes.metrics.repairAttempts, 1);
    assert.equal(emptyRes.tasks.length, 2);
    assert.ok(emptyRes.trace.some((s) => s.node === 'node3_program_validator' && s.summary.includes('空任务列表')));

    // 场景 3：节点二给“小林负责整理访谈记录。”编造无依据截止日期“周五前”
    const dueRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '无依据日期拦截',
          rawText,
          engine: 'demo-mock',
          simulate: { hallucinateDueDateOnce: true }
        })
      })
    ).json();
    assert.equal(dueRes.metrics.repairAttempts, 1);
    assert.equal(dueRes.tasks[1].dueDate, null);
    assert.ok(dueRes.trace.some((s) => s.node === 'node3_program_validator' && s.summary.includes('截止日期')));
  });
});

test('4C. 异常输出（跨句误归属、冲突二选一与修正上限回退）', async () => {
  await withServer(async ({ baseUrl }) => {
    const rawConflict = '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。';
    const cRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '冲突二选一拦截',
          rawText: rawConflict,
          engine: 'demo-mock',
          simulate: { silentConflictPickOnce: true }
        })
      })
    ).json();
    assert.equal(cRes.metrics.repairAttempts, 1);
    assert.equal(cRes.tasks[0].status, 'conflict');
    assert.equal(cRes.tasks[0].priority, 'P0');
    assert.equal(cRes.tasks[0].owner, null);

    // 持续异常格式：严格止步 1 次修正并保留节点一清单回退人工
    const fbRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '修正上限回退',
          rawText: '周五前交原型。小林负责整理访谈记录。',
          engine: 'demo-mock',
          simulate: { alwaysInvalidFormat: true }
        })
      })
    ).json();
    assert.equal(fbRes.metrics.repairAttempts, 1);
    assert.equal(fbRes.status, 'manual_fallback');
    assert.equal(fbRes.tasks.length, 2);
  });
});

test('5. 服务超时与全局重试预算（审阅补充检查）：全流程共享 1 次超时重试额度', async () => {
  await withServer(async ({ baseUrl }) => {
    // 5A: 单次超时恢复
    const onceRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '单次超时重试',
          rawText: '小王负责本周五前提交论文初稿。',
          engine: 'demo-mock',
          simulate: { timeoutMode: 'once' }
        })
      })
    ).json();
    assert.equal(onceRes.metrics.timeoutRetries, 1);
    assert.equal(onceRes.status, 'completed');

    // 5B: 持续超时回退
    const alwaysRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '持续超时回退',
          rawText: '周五前交原型。小林负责整理访谈记录。',
          engine: 'demo-mock',
          simulate: { timeoutMode: 'always' }
        })
      })
    ).json();
    assert.equal(alwaysRes.metrics.timeoutRetries, 1);
    assert.equal(alwaysRes.status, 'manual_fallback');

    // 5C: 跨节点均超时 -> 节点一耗尽全局唯一 1 次额度，节点二超时后不得再重试，直接回退
    const crossNodeRes = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '跨节点共享超时预算',
          rawText: '周五前交原型。小林负责整理访谈记录。',
          engine: 'demo-mock',
          simulate: { timeoutMode: 'eachNodeOnce' }
        })
      })
    ).json();
    assert.equal(crossNodeRes.metrics.timeoutRetries, 1);
    assert.equal(crossNodeRes.status, 'manual_fallback');
    assert.equal(crossNodeRes.tasks.length, 2);
  });
});

test('6. 离线演示三项反例修复验收（审阅问题 #3）：斜杠日期、同名词不同动作、无待办寒暄句', async () => {
  await withServer(async ({ baseUrl }) => {
    // 反例 1：斜杠日期 2026/12/25前 不得因证据分隔符丢失
    const rDate = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '斜杠日期测试',
          rawText: '小王负责在2026/12/25前提交报告。',
          engine: 'demo-mock'
        })
      })
    ).json();
    assert.equal(rDate.status, 'completed');
    assert.equal(rDate.tasks.length, 1);
    assert.equal(rDate.tasks[0].owner, '小王');
    assert.equal(rDate.tasks[0].dueDate, '2026/12/25前');

    // 反例 2：共享名词“实验数据”但动作分别为“整理”和“分析”，必须拆为 2 项独立任务
    const rTwoActions = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '同名词不同动作测试',
          rawText: '小张负责整理实验数据。小李负责分析实验数据。',
          engine: 'demo-mock'
        })
      })
    ).json();
    assert.equal(rTwoActions.status, 'completed');
    assert.equal(rTwoActions.tasks.length, 2);
    assert.equal(rTwoActions.tasks[0].owner, '小张');
    assert.equal(rTwoActions.tasks[1].owner, '小李');
    assert.equal(rTwoActions.tasks[0].status, 'verified');
    assert.equal(rTwoActions.tasks[1].status, 'verified');

    // 反例 3：纯寒暄“大家辛苦了。”不生成待认领任务，返回 no_tasks
    const rNoTasks = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '纯寒暄测试',
          rawText: '大家辛苦了。',
          engine: 'demo-mock'
        })
      })
    ).json();
    assert.equal(rNoTasks.status, 'no_tasks');
    assert.equal(rNoTasks.tasks.length, 0);
    assert.equal(rNoTasks.requiresHumanReview, false);
    assert.equal(rNoTasks.metrics.evidenceMatchRate, null);
  });
});

test('7. 导出 Markdown/CSV、历史状态筛选与删除记录，以及精简已移除的对比评测接口', async () => {
  await withServer(async ({ baseUrl }) => {
    const record = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '导出测试会议',
          rawText: '小王负责在本周五前完成系统原型设计。',
          engine: 'demo-mock'
        })
      })
    ).json();

    const mdText = await (await fetch(`${baseUrl}/api/runs/${encodeURIComponent(record.id)}/export?format=md`)).text();
    assert.ok(mdText.includes('# 导出测试会议'));
    assert.ok(mdText.includes('@小王'));
    assert.ok(mdText.includes('[P0]'));

    const csvRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(record.id)}/export?format=csv`);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.equal(csvBuf[0], 0xef);
    assert.equal(csvBuf[1], 0xbb);
    assert.equal(csvBuf[2], 0xbf);
    assert.ok(csvBuf.toString('utf-8').includes('小王'));

    const filtered = await (await fetch(`${baseUrl}/api/runs?status=completed`)).json();
    assert.equal(filtered.runs.length, 1);

    const delRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(record.id)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/runs/${encodeURIComponent(record.id)}`)).status, 404);

    // 确认已精简移除的对比评测端点返回 404
    const rmCmp = await fetch(`${baseUrl}/api/compare`, { method: 'POST', body: '{}' });
    const rmBm = await fetch(`${baseUrl}/api/benchmark`, { method: 'POST', body: '{}' });
    assert.equal(rmCmp.status, 404);
    assert.equal(rmBm.status, 404);
  });
});

test('8. 本地大模型引擎适配与 <think> 清洗协议测试（含冲突优先级强制 P0）', async () => {
  const { stripThinkingTags } = await import('../src/workflow/llmClient.js');
  assert.equal(stripThinkingTags('<think>正在思考...</think>\n{"tasks":[]}'), '{"tasks":[]}');

  const http = await import('node:http');
  const mockLocalServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', device: 'Test GPU (Vulkan)' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf-8'); });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const sys = parsed.messages?.[0]?.content || '';
        const isNode1 = sys.includes('【节点一');
        // 故意让模拟本地模型给冲突任务返回 priority: "P2"，验证程序强制纠偏为 P0
        const reply = isNode1
          ? '<think>思考过程</think>{"tasks":[{"id":"task-1","title":"整理需求文档","evidence":"需求文档先由小赵负责整理。 / 会上讨论后改为由小陈负责需求文档。"}]}'
          : '{"tasks":[{"id":"task-1","title":"整理需求文档","owner":null,"dueDate":null,"priority":"P2","evidence":"需求文档先由小赵负责整理。 / 会上讨论后改为由小陈负责需求文档。","conflictNote":"小赵 vs 小陈"}]}';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: reply } }],
          usage: { total_tokens: 188 },
          timings: { predicted_per_second: 14.5 }
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockLocalServer.listen(0, '127.0.0.1', resolve));
  const localPort = mockLocalServer.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-minutes-local-test-'));

  try {
    const customConfig = {
      port: 0,
      defaultEngine: 'auto',
      llmApiKey: '',
      llmBaseUrl: 'https://api.openai.com/v1',
      llmModel: 'gpt-4o-mini',
      llmTimeoutMs: 5000,
      localLlmPort: localPort,
      localLlmBaseUrl: `http://127.0.0.1:${localPort}/v1`,
      localLlmModelsDir: path.join(ROOT_DIR, 'models'),
      localLlmModelPath: path.join(ROOT_DIR, 'models', 'Qwen3-8B-Q4_K_M.gguf'),
      localLlmModelName: 'Qwen3-8B-Q4_K_M',
      localLlmBinary: '',
      localLlmGpuLayers: 99,
      localLlmCtxSize: 4096,
      localLlmThreads: 4,
      localLlmTimeoutMs: 10000,
      localLlmEnableThinking: false,
      maxRepairAttempts: 1,
      maxTimeoutRetries: 1,
      mode: 'demo-mock',
      dataDir: tmpDir,
      runsFile: path.join(tmpDir, 'runs.json'),
      publicDir: path.join(ROOT_DIR, 'public')
    };

    const { server } = createAppServer(customConfig);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const analyzeRes = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '本地模型冲突优先级纠偏测试',
          rawText: '需求文档先由小赵负责整理。会上讨论后改为由小陈负责需求文档。',
          engine: 'local-llm'
        })
      });
      assert.equal(analyzeRes.status, 200);
      const data = await analyzeRes.json();
      assert.equal(data.mode, 'local-llm');
      assert.equal(data.tasks[0].status, 'conflict');
      assert.equal(data.tasks[0].priority, 'P0');
      assert.deepEqual(data.tasks[0].conflictTypes, ['owner']);
      assert.equal(data.metrics.tokensPerSecond, 14.5);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    mockLocalServer.closeAllConnections?.();
    await new Promise((resolve) => mockLocalServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
