import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.js';
import { ROOT_DIR } from '../src/config.js';

async function withTempApp(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-minutes-sys-'));
  const customConfig = {
    port: 0,
    defaultEngine: 'demo-mock',
    llmApiKey: '',
    llmBaseUrl: 'https://api.openai.com/v1',
    llmModel: 'demo-mock-v1',
    llmTimeoutMs: 5000,
    localLlmPort: 18999,
    localLlmBaseUrl: 'http://127.0.0.1:18999/v1',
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
    await fn({ baseUrl });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('SYS-1. API 输入边界校验：空文本、超长文本、非法 JSON、未配置云端 Key、未启动本地模型', async () => {
  await withTempApp(async ({ baseUrl }) => {
    // 1) 空文本 -> 400
    const rEmpty = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText: '   ' })
    });
    assert.equal(rEmpty.status, 400);
    assert.equal((await rEmpty.json()).error, 'BAD_REQUEST');

    // 2) 超长文本 (>10000) -> 400
    const rLong = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText: '测'.repeat(10001) })
    });
    assert.equal(rLong.status, 400);

    // 3) 非法 JSON 请求体 -> 400
    const rBadJson = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json'
    });
    assert.equal(rBadJson.status, 400);

    // 4) 指定未启动的 local-llm -> 400 并给出友好提示
    const rLocalDown = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText: '周五前交原型。', engine: 'local-llm' })
    });
    assert.equal(rLocalDown.status, 400);
    const localDownBody = await rLocalDown.json();
    assert.ok(localDownBody.message.includes('尚未就绪'));

    // 5) 指定未配置密钥的 live-llm -> 400
    const rCloudDown = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText: '周五前交原型。', engine: 'live-llm' })
    });
    assert.equal(rCloudDown.status, 400);
    assert.ok((await rCloudDown.json()).message.includes('LLM_API_KEY'));
  });
});

test('SYS-2. 资源不存在与静态安全边界：404 处理、路径穿越拦截、静态资源 200', async () => {
  await withTempApp(async ({ baseUrl }) => {
    const r404 = await fetch(`${baseUrl}/api/runs/non-existent-id`);
    assert.equal(r404.status, 404);

    const del404 = await fetch(`${baseUrl}/api/runs/non-existent-id`, { method: 'DELETE' });
    assert.equal(del404.status, 404);

    const exp404 = await fetch(`${baseUrl}/api/runs/non-existent-id/export?format=md`);
    assert.equal(exp404.status, 404);

    // 路径穿越尝试不应读取源码
    const traversal = await fetch(`${baseUrl}/..%2Fsrc%2Fconfig.js`);
    assert.ok(traversal.status === 403 || traversal.status === 404);

    // 静态前端资源正常返回
    for (const asset of ['/', '/styles.css', '/app.js']) {
      const res = await fetch(`${baseUrl}${asset}`);
      assert.equal(res.status, 200);
    }
  });
});

test('SYS-3. 人工确认状态机：部分补填仍保持 needs_review，全部补填后转 completed', async () => {
  await withTempApp(async ({ baseUrl }) => {
    const rawText = '月底前完成实验数据清洗。小周负责撰写论文初稿。下周二前核对经费预算。';
    const created = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '多任务缺口确认测试', rawText, engine: 'demo-mock' })
      })
    ).json();

    assert.equal(created.status, 'needs_review');
    assert.equal(created.tasks.length, 3);
    assert.equal(created.tasks[0].owner, null);
    assert.equal(created.tasks[1].owner, '小周');
    assert.equal(created.tasks[2].owner, null);

    // 非法 confirm payload -> 400
    const badConfirm = await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: 'not-array' })
    });
    assert.equal(badConfirm.status, 400);

    // 第一次人工确认：仅补填第 1 项，第 3 项仍空 -> 应保持 needs_review
    const partialTasks = created.tasks.map((t, i) => (i === 0 ? { ...t, owner: '小马' } : t));
    const partialRes = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: partialTasks, reviewerNote: '先确定数据清洗负责人' })
      })
    ).json();
    assert.equal(partialRes.status, 'needs_review');
    assert.equal(partialRes.requiresHumanReview, true);

    // 第二次人工确认：补齐第 3 项 -> 应转为 completed
    const fullTasks = partialRes.tasks.map((t, i) => (i === 2 ? { ...t, owner: '小杨' } : t));
    const fullRes = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: fullTasks, reviewerNote: '全部确认完毕' })
      })
    ).json();
    assert.equal(fullRes.status, 'completed');
    assert.equal(fullRes.requiresHumanReview, false);
    assert.equal(fullRes.tasks[2].owner, '小杨');
  });
});

test('SYS-4. 抗干扰与混合复杂组会端到端验证（demo-mock）', async () => {
  await withTempApp(async ({ baseUrl }) => {
    const tc2 = '各位同学下午好，今天天气不错，我们简单同步一下本周进度。张博士负责周四下午前完成基线实验对比分析。李同学在12月28日前整理好数据集标注说明文档。今天的例会就到这里，大家辛苦了。';
    const r2 = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'TC-02 抗寒暄干扰', rawText: tc2, engine: 'demo-mock' })
      })
    ).json();
    assert.equal(r2.status, 'completed');
    assert.equal(r2.tasks.length, 2);
    assert.equal(r2.tasks[0].owner, '张博士');
    assert.equal(r2.tasks[1].owner, '李同学');

    const tc7 = '本周课题组例会现在开始。小吴负责周五前完成后端接口联调。周日前更新答辩材料。实验方案原定由小郑负责，后来刘老师提出实验方案改由小孙负责。';
    const r7 = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'TC-07 混合综合组会', rawText: tc7, engine: 'demo-mock' })
      })
    ).json();
    assert.equal(r7.status, 'needs_review');
    assert.equal(r7.tasks.length, 3);
    assert.equal(r7.tasks[0].owner, '小吴');
    assert.equal(r7.tasks[1].owner, null);
    assert.equal(r7.tasks[2].status, 'conflict');
    assert.equal(r7.tasks[2].owner, null);
  });
});
