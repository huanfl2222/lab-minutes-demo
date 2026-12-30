import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig, parseBoundedInt, ROOT_DIR } from '../src/config.js';
import { validateNode1Output, validateNode2Output } from '../src/workflow/validator.js';
import { exportRunToCsv, sanitizeCsvFormula } from '../src/workflow/exporter.js';
import { createAppServer } from '../src/server.js';
import {
  computeHighlightRanges,
  normalizeTaskForEditor,
  computeTriageSummary,
  findNextPendingTaskId,
  resolveEffectiveEngineInfo,
  createAsyncGuard,
  applyAiProposalToTask,
  applyAllAiProposals
} from '../public/uiState.js';

async function withTempApp(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-minutes-codex-'));
  const cfg = {
    ...getConfig({ MAX_REPAIR_ATTEMPTS: '1', MAX_TIMEOUT_RETRIES: '1' }),
    port: 0,
    defaultEngine: 'demo-mock',
    llmApiKey: '',
    localLlmPort: 18997,
    localLlmBaseUrl: 'http://127.0.0.1:18997/v1',
    dataDir: tmpDir,
    runsFile: path.join(tmpDir, 'runs.json')
  };
  const { server } = createAppServer(cfg);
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

test('R01. 任务 ID 首尾空格规范化：防止带空格 ID 绕过权威证据与重复检测', () => {
  const rawText = '张三负责写报告。李四负责绘图。';
  const node1Tasks = [{ id: 'a', title: '写报告', evidence: '张三负责写报告' }];
  // Codex 精确复现反例：节点二用 " a " 企图借用李四的证据和负责人
  const res = validateNode2Output(
    JSON.stringify({
      tasks: [{ id: ' a ', title: '写报告', evidence: '李四负责绘图', owner: '李四', dueDate: null, priority: 'P1' }]
    }),
    rawText,
    node1Tasks
  );
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('超出了节点一锁定')));
  assert.ok(res.errors.some((e) => e.includes('疑似相邻任务跨句误归属')));

  // 空白 ID 与规范化后重复 ID 均拦截
  const dupNode1 = validateNode1Output(
    JSON.stringify({
      tasks: [
        { id: 'task-1', title: '写报告', evidence: '张三负责写报告' },
        { id: ' task-1 ', title: '绘图', evidence: '李四负责绘图' }
      ]
    }),
    rawText
  );
  assert.equal(dupNode1.valid, false);
  assert.ok(dupNode1.errors.some((e) => e.includes('重复任务 ID')));

  const blankNode1 = validateNode1Output(
    JSON.stringify({ tasks: [{ id: '   ', title: '写报告', evidence: '张三负责写报告' }] }),
    rawText
  );
  assert.equal(blankNode1.valid, false);
});

test('R07. 重试与修正上限配置：严格限定整数 0..1，拦截 2/负数/小数/非数字', () => {
  assert.equal(parseBoundedInt('2', 1, 0, 1), 1);
  assert.equal(parseBoundedInt('0', 1, 0, 1), 0);
  assert.equal(parseBoundedInt('-3', 1, 0, 1), 0);
  assert.equal(parseBoundedInt('1.5', 1, 0, 1), 1);
  assert.equal(parseBoundedInt('abc', 1, 0, 1), 1);

  const cfgOver = getConfig({ MAX_REPAIR_ATTEMPTS: '2', MAX_TIMEOUT_RETRIES: '5' });
  assert.equal(cfgOver.maxRepairAttempts, 1);
  assert.equal(cfgOver.maxTimeoutRetries, 1);

  const cfgDecimal = getConfig({ MAX_REPAIR_ATTEMPTS: '1.8', MAX_TIMEOUT_RETRIES: '-1' });
  assert.equal(cfgDecimal.maxRepairAttempts, 1);
  assert.equal(cfgDecimal.maxTimeoutRetries, 0);
});

test('R03 & R02. 双重冲突分步裁决（正序 & 逆序）及再次保存不丢失 noDueDateConfirmed', async () => {
  await withTempApp(async ({ baseUrl }) => {
    const rawText = '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。';
    const created = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '双重冲突分步裁决', rawText, engine: 'demo-mock' })
      })
    ).json();

    assert.equal(created.status, 'needs_review');
    assert.deepEqual(created.tasks[0].conflictTypes, ['owner', 'dueDate']);

    // 第一步（正序）：先裁决「暂不设截止日」，暂不填负责人 -> 应仅剩 owner 冲突，且持久化 noDueDateConfirmed=true
    const step1 = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: [{ ...created.tasks[0], noDueDateConfirmed: true }]
        })
      })
    ).json();

    assert.equal(step1.status, 'needs_review');
    assert.deepEqual(step1.tasks[0].conflictTypes, ['owner']);
    assert.equal(step1.tasks[0].noDueDateConfirmed, true);

    // 第二步：补填负责人，不重复传 noDueDateConfirmed -> 服务端继承 true，整单完成且保留「暂不设截止日」
    const { noDueDateConfirmed: _omit, ...withoutFlag } = step1.tasks[0];
    const step2 = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: [{ ...withoutFlag, owner: '小李' }]
        })
      })
    ).json();

    assert.equal(step2.status, 'completed');
    assert.equal(step2.tasks[0].owner, '小李');
    assert.equal(step2.tasks[0].noDueDateConfirmed, true);

    // 第三步：再新增一行保存，前端编辑器模型与后端继续保持原任务 noDueDateConfirmed=true
    const editorTask = normalizeTaskForEditor(step2.tasks[0]);
    assert.equal(editorTask.noDueDateConfirmed, true);
    const step3 = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: [
            editorTask,
            { id: 'task-manual-extra', title: '会后邮件同步', owner: '小王', dueDate: null, priority: 'P2', evidence: '' }
          ]
        })
      })
    ).json();
    assert.equal(step3.status, 'completed');
    assert.equal(step3.tasks[0].noDueDateConfirmed, true);

    const md = await (await fetch(`${baseUrl}/api/runs/${created.id}/export?format=md`)).text();
    assert.ok(md.includes('暂不设截止日'));

    // 逆序测试：另起一条记录，先填负责人，再裁决日期
    const created2 = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '逆序分步裁决', rawText, engine: 'demo-mock' })
      })
    ).json();
    const rev1 = await (
      await fetch(`${baseUrl}/api/runs/${created2.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...created2.tasks[0], owner: '小张' }] })
      })
    ).json();
    assert.equal(rev1.status, 'needs_review');
    assert.deepEqual(rev1.tasks[0].conflictTypes, ['dueDate']);

    const rev2 = await (
      await fetch(`${baseUrl}/api/runs/${created2.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...rev1.tasks[0], dueDate: '下周一' }] })
      })
    ).json();
    assert.equal(rev2.status, 'completed');
    assert.equal(rev2.tasks[0].dueDate, '下周一');
    assert.equal(rev2.tasks[0].noDueDateConfirmed, false);
  });
});

test('R08 & R09. 人工确认接口严格校验：拒绝空标题、重复 ID、伪造证据、非布尔 noDueDateConfirmed 及日期互斥', async () => {
  await withTempApp(async ({ baseUrl }) => {
    const rawText = '周五前交原型。小林负责整理访谈记录。';
    const created = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '非法 PATCH 校验', rawText, engine: 'demo-mock' })
      })
    ).json();

    const patch = (tasks) =>
      fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks })
      });

    // 1) 空标题 -> 400
    const rEmptyTitle = await patch([{ ...created.tasks[0], title: '   ', owner: '小王' }]);
    assert.equal(rEmptyTitle.status, 400);
    assert.equal((await rEmptyTitle.json()).field, 'title');

    // 2) 重复 ID -> 400
    const rDupId = await patch([
      { ...created.tasks[0], owner: '小王' },
      { ...created.tasks[1], id: created.tasks[0].id }
    ]);
    assert.equal(rDupId.status, 400);
    assert.equal((await rDupId.json()).field, 'id');

    // 3) 篡改既有任务权威证据 -> 400
    const rTamperEv = await patch([{ ...created.tasks[0], owner: '小王', evidence: '伪造的会议原句' }]);
    assert.equal(rTamperEv.status, 400);
    assert.equal((await rTamperEv.json()).field, 'evidence');

    // 4) 新增任务伪造不存在的原文证据 -> 400
    const rFakeNewEv = await patch([
      { ...created.tasks[0], owner: '小王' },
      { id: 'task-new', title: '新任务', owner: '小李', dueDate: null, priority: 'P1', evidence: '原文不存在的话' }
    ]);
    assert.equal(rFakeNewEv.status, 400);
    assert.equal((await rFakeNewEv.json()).field, 'evidence');

    // 5) 非布尔字符串 "false" 作为 noDueDateConfirmed -> 400 (R09)
    const rStrBool = await patch([{ ...created.tasks[0], owner: '小王', dueDate: null, noDueDateConfirmed: 'false' }]);
    assert.equal(rStrBool.status, 400);
    assert.equal((await rStrBool.json()).field, 'noDueDateConfirmed');

    // 6) 同时传具体日期和 noDueDateConfirmed: true -> 400 (R09)
    const rContradict = await patch([{ ...created.tasks[0], owner: '小王', dueDate: '周五前', noDueDateConfirmed: true }]);
    assert.equal(rContradict.status, 400);
    assert.equal((await rContradict.json()).field, 'dueDate');
  });
});

test('R11. CSV 导出公式注入防护：转义 =/+/-/@ 及前导控制字符并保留引号与 BOM', () => {
  assert.equal(sanitizeCsvFormula('=CMD()'), "'=CMD()");
  assert.equal(sanitizeCsvFormula('+1+2'), "'+1+2");
  assert.equal(sanitizeCsvFormula('-SUM(A1:A2)'), "'-SUM(A1:A2)");
  assert.equal(sanitizeCsvFormula('@SUM(1,2)'), "'@SUM(1,2)");
  assert.equal(sanitizeCsvFormula('\t=1+1'), "'\t=1+1");
  assert.equal(sanitizeCsvFormula('正常任务 "带引号"'), '正常任务 "带引号"');

  const csv = exportRunToCsv({
    id: 'run-csv',
    title: '安全导出测试',
    tasks: [
      {
        id: 'task-1',
        priority: 'P0',
        title: '=HYPERLINK("http://evil")',
        owner: '@admin',
        dueDate: '周五前',
        status: 'verified',
        evidence: '包含"引号"与\n换行',
        conflictNote: '+2-1'
      }
    ]
  });
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"\'=HYPERLINK(""http://evil"")"'));
  assert.ok(csv.includes('"\'@admin"'));
  assert.ok(csv.includes('"\'+2-1"'));
});

test('R05, R06, R12, R15. 前端纯状态模块：区间高亮、引擎解析、分诊统计与异步过期响应防抖', () => {
  // R12: 重复命中与重叠区间合并
  const ranges = computeHighlightRanges('提交原型。随后再次提交原型。', ['提交原型']);
  assert.equal(ranges.length, 2);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges[1].start, 9);

  const overlap = computeHighlightRanges('周五前交原型', ['周五前交', '前交原型']);
  assert.equal(overlap.length, 1);
  assert.equal(overlap[0].text, '周五前交原型');

  // R06: auto 模式下命中本机 Qwen3-8B
  const info = resolveEffectiveEngineInfo('auto', {
    localLlm: { ready: true, modelName: 'Qwen3-8B-Q4_K_M', device: 'Intel Arc (VULKAN)' }
  });
  assert.equal(info.engine, 'local-llm');
  assert.equal(info.isSlow, true);
  assert.ok(info.label.includes('Qwen3-8B-Q4_K_M'));

  // R16: 分诊统计
  const triage = computeTriageSummary([
    { status: 'conflict', conflictTypes: ['dueDate'], owner: '小王' },
    { status: 'needs_owner', conflictTypes: [], owner: null },
    { status: 'verified', conflictTypes: [], owner: '小林' }
  ]);
  assert.deepEqual(triage, { total: 3, conflictCount: 1, missingOwnerCount: 1, doneCount: 1, pendingCount: 2 });

  // R05: 乱序历史加载与后台分析防覆盖
  const guard = createAsyncGuard();
  guard.markViewChanged('run-1');
  const analyzeTok = guard.beginAnalyze();
  const slowHist = guard.beginHistoryLoad();
  const fastHist = guard.beginHistoryLoad();
  assert.equal(guard.canApplyHistoryLoad(slowHist), false);
  assert.equal(guard.canApplyHistoryLoad(fastHist), true);
  assert.equal(guard.shouldAutoRenderAnalyzeResult(analyzeTok), false);

  // CR01: 历史加载期间用户发生新编辑 -> 历史加载令牌失效，不覆盖新编辑
  const histDuringEdit = guard.beginHistoryLoad();
  guard.markEdited();
  assert.equal(guard.canApplyHistoryLoad(histDuringEdit), false);

  // CR02: 保存期间用户发生新编辑 -> 保存令牌失效，不覆盖新编辑
  guard.markViewChanged('run-2');
  const saveTok = guard.beginSave('run-2');
  assert.equal(guard.canApplySaveResult(saveTok), true);
  guard.markEdited();
  assert.equal(guard.canApplySaveResult(saveTok), false);

  // CR05: 下一项待处理循环遍历，不会永远停在首项
  const pendingList = [
    { id: 't1', status: 'conflict', conflictTypes: ['owner'], owner: null },
    { id: 't2', status: 'verified', conflictTypes: [], owner: '小林' },
    { id: 't3', status: 'needs_owner', conflictTypes: [], owner: null }
  ];
  assert.equal(findNextPendingTaskId(pendingList, null), 't1');
  assert.equal(findNextPendingTaskId(pendingList, 't1'), 't3');
  assert.equal(findNextPendingTaskId(pendingList, 't3'), 't1');

  // CR06: 相邻但不重叠的重复匹配保持为独立区间
  const adj = computeHighlightRanges('abab', ['ab']);
  assert.equal(adj.length, 2);
  assert.equal(adj[0].start, 0);
  assert.equal(adj[0].end, 2);
  assert.equal(adj[1].start, 2);
  assert.equal(adj[1].end, 4);

  // CR07: 引擎超时与重试说明动态读取健康配置
  const customEngineInfo = resolveEffectiveEngineInfo('local-llm', {
    localLlm: { ready: true, modelName: 'Qwen3-8B-Q4_K_M', device: 'CPU' },
    localTimeoutMs: 45000,
    maxTimeoutRetries: 0
  });
  assert.ok(customEngineInfo.timeoutNote.includes('45 秒'));
  assert.ok(customEngineInfo.timeoutNote.includes('不自动重试'));
});

test('CR04 & CR08. 撤销「暂不设截止日」恢复原日期冲突，以及删除后 PATCH 返回 404', async () => {
  await withTempApp(async ({ baseUrl }) => {
    // 1) 单日期冲突：先裁决为暂不设截止日 -> 完成；再撤销 -> 必须恢复 conflict
    const rawDateConflict = '小王负责周五前交原型。原型截止时间改为周一。';
    const created = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '撤销日期裁决测试', rawText: rawDateConflict, engine: 'demo-mock' })
      })
    ).json();

    const confirmedNoDue = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...created.tasks[0], noDueDateConfirmed: true }] })
      })
    ).json();
    assert.equal(confirmedNoDue.status, 'completed');
    assert.equal(confirmedNoDue.tasks[0].noDueDateConfirmed, true);

    const revoked = await (
      await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...confirmedNoDue.tasks[0], dueDate: null, noDueDateConfirmed: false }] })
      })
    ).json();
    assert.equal(revoked.status, 'needs_review');
    assert.equal(revoked.tasks[0].status, 'conflict');
    assert.deepEqual(revoked.tasks[0].conflictTypes, ['dueDate']);
    assert.equal(revoked.tasks[0].noDueDateConfirmed, false);

    // 2) 双重冲突：先裁决暂不设截止日，再撤销同时补填负责人 -> 仍须恢复日期冲突，不能误标 completed
    const rawDouble = '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。';
    const dCreated = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '双重冲突撤销测试', rawText: rawDouble, engine: 'demo-mock' })
      })
    ).json();
    const dStep1 = await (
      await fetch(`${baseUrl}/api/runs/${dCreated.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...dCreated.tasks[0], noDueDateConfirmed: true }] })
      })
    ).json();
    assert.deepEqual(dStep1.tasks[0].conflictTypes, ['owner']);

    const dStep2Revoke = await (
      await fetch(`${baseUrl}/api/runs/${dCreated.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...dStep1.tasks[0], owner: '小李', dueDate: null, noDueDateConfirmed: false }] })
      })
    ).json();
    assert.equal(dStep2Revoke.status, 'needs_review');
    assert.equal(dStep2Revoke.tasks[0].status, 'conflict');
    assert.deepEqual(dStep2Revoke.tasks[0].conflictTypes, ['dueDate']);

    // 3) CR08: 记录删除后 PATCH 返回 404（非 200 null）
    await fetch(`${baseUrl}/api/runs/${created.id}`, { method: 'DELETE' });
    const patchDeleted = await fetch(`${baseUrl}/api/runs/${created.id}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: created.tasks })
    });
    assert.equal(patchDeleted.status, 404);
  });
});

test('v0.6.0 AI 决策建议与零打字一键拍板闭环（冲突推荐 + 暂不指派合法归档）', async () => {
  await withTempApp(async ({ baseUrl }) => {
    // 场景 A：双重变更冲突 -> 事实层保持 null，AI 建议层精准推荐最新负责人与排期，一键采纳直接完成
    const rawDouble = '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。';
    const dRun = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '双重变更AI拍板', rawText: rawDouble, engine: 'demo-mock' })
      })
    ).json();

    assert.equal(dRun.status, 'needs_review');
    assert.equal(dRun.tasks[0].owner, null);
    assert.equal(dRun.tasks[0].dueDate, null);
    assert.ok(dRun.tasks[0].aiProposal);
    assert.equal(dRun.tasks[0].aiProposal.recommendedOwner, '小李');
    assert.equal(dRun.tasks[0].aiProposal.recommendedDueDate, '下周一');
    assert.deepEqual(dRun.tasks[0].aiProposal.ownerCandidates, ['小李', '小张']);
    assert.deepEqual(dRun.tasks[0].aiProposal.dueDateCandidates, ['下周一', '下周三前']);
    assert.equal(dRun.tasks[0].aiProposal.confidence, 'high');

    const appliedDouble = applyAllAiProposals(dRun.tasks);
    const dConfirmed = await (
      await fetch(`${baseUrl}/api/runs/${dRun.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: appliedDouble, reviewerNote: '采纳 AI 预判建议并一键拍板' })
      })
    ).json();
    assert.equal(dConfirmed.status, 'completed');
    assert.equal(dConfirmed.tasks[0].owner, '小李');
    assert.equal(dConfirmed.tasks[0].dueDate, '下周一');
    assert.equal(dConfirmed.tasks[0].aiProposal, null);

    // 场景 B：信息缺失 -> AI 建议「暂不指派（待认领）」并附参会人候选，一键拍板无需手填人名即可完成
    const rawMissing = '周五前交原型。小林负责整理访谈记录。';
    const mRun = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '信息缺失一键拍板', rawText: rawMissing, engine: 'demo-mock' })
      })
    ).json();

    assert.equal(mRun.tasks[0].owner, null);
    assert.ok(mRun.tasks[0].aiProposal);
    assert.equal(mRun.tasks[0].aiProposal.recommendedOwner, null);
    assert.equal(mRun.tasks[0].aiProposal.ownerUnassigned, true);
    assert.ok(mRun.tasks[0].aiProposal.ownerCandidates.includes('小林'));
    assert.equal(mRun.tasks[1].aiProposal, null);

    const appliedMissing = applyAllAiProposals(mRun.tasks);
    assert.equal(appliedMissing[0].owner, null);
    assert.equal(appliedMissing[0].ownerUnassignedConfirmed, true);
    assert.equal(computeTriageSummary(appliedMissing).pendingCount, 0);

    const mConfirmed = await (
      await fetch(`${baseUrl}/api/runs/${mRun.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: appliedMissing })
      })
    ).json();
    assert.equal(mConfirmed.status, 'completed');
    assert.equal(mConfirmed.requiresHumanReview, false);
    assert.equal(mConfirmed.tasks[0].owner, null);
    assert.equal(mConfirmed.tasks[0].ownerUnassignedConfirmed, true);
    assert.equal(mConfirmed.tasks[0].status, 'manual_confirmed');

    // 导出验证
    const md = await (await fetch(`${baseUrl}/api/runs/${mRun.id}/export?format=md`)).text();
    assert.ok(md.includes('暂不指派'));
    const csv = await (await fetch(`${baseUrl}/api/runs/${mRun.id}/export?format=csv`)).text();
    assert.ok(csv.includes('暂不指派'));

    // 严格校验：非布尔值 / 与具体负责人互斥 / 撤销恢复 needs_owner
    const badBool = await fetch(`${baseUrl}/api/runs/${mRun.id}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: [{ ...mConfirmed.tasks[0], ownerUnassignedConfirmed: 'true' }, mConfirmed.tasks[1]] })
    });
    assert.equal(badBool.status, 400);
    assert.equal((await badBool.json()).field, 'ownerUnassignedConfirmed');

    const badBoth = await fetch(`${baseUrl}/api/runs/${mRun.id}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: [{ ...mConfirmed.tasks[0], owner: '小王', ownerUnassignedConfirmed: true }, mConfirmed.tasks[1]] })
    });
    assert.equal(badBoth.status, 400);
    assert.equal((await badBoth.json()).field, 'owner');

    const revoked = await (
      await fetch(`${baseUrl}/api/runs/${mRun.id}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: [{ ...mConfirmed.tasks[0], owner: null, ownerUnassignedConfirmed: false }, mConfirmed.tasks[1]] })
      })
    ).json();
    assert.equal(revoked.status, 'needs_review');
    assert.equal(revoked.tasks[0].status, 'needs_owner');
    assert.equal(revoked.tasks[0].ownerUnassignedConfirmed, false);
    assert.ok(revoked.tasks[0].aiProposal);
  });
});

test('v0.6.1 长文本复杂例会回归：跨段变更精准归并、由X在日期前人名识别与超时回退建议保真', async () => {
  const { consolidateAmendmentTasks, detectEvidenceConflicts, buildAiProposal } = await import(
    '../src/workflow/textRules.js'
  );

  // 1) 精确复现真实运行中的跨段归并 bug：「相关工作文献综述表格提前到本周四晚上前」必须归并回 task-4，绝不可误挂到相邻的 task-6（402机房）
  const rawNode1 = [
    { id: 'task-1', title: '完成多轮对话样本的清洗与去重', evidence: '小李负责在本周四下午前完成多轮对话样本的清洗与去重' },
    { id: 'task-2', title: '分析实验数据并输出错误类型统计图', evidence: '小周负责下周一前分析这批实验数据并输出错误类型统计图' },
    { id: 'task-3', title: '提交Vulkan量化推理的性能压测报告', evidence: '原定由小王在2026/12/30前提交Vulkan量化推理的性能压测报告' },
    { id: 'task-4', title: '整理相关工作（Related Work）章节的文献综述表格', evidence: '小赵负责本周五前整理完相关工作（Related Work）章节的文献综述表格' },
    { id: 'task-5', title: '更新实验室主页上的最新论文列表和代码仓库链接', evidence: '周五前需要更新实验室主页上的最新论文列表和代码仓库链接' },
    { id: 'task-6', title: '完成402机房两台主机的电源巡检和备份盘检查', evidence: '下周二前要完成402机房两台主机的电源巡检和备份盘检查' },
    { id: 'task-7', title: '性能压测报告改派', evidence: '本地推理加速模块的性能压测报告改由陈博士负责，截止时间顺延到2027/01/03前' },
    { id: 'task-8', title: '文献综述表格提前', evidence: '相关工作文献综述表格的截止时间提前到本周四晚上前' }
  ];
  const { tasks: merged, mergedCount } = consolidateAmendmentTasks(rawNode1);
  assert.equal(mergedCount, 2);
  assert.equal(merged.length, 6);
  // task-3 应归并陈博士+2027/01/03，且同时检出 owner 与 dueDate 双重冲突（修复“由小王在2026/12/30前”漏检小王）
  assert.ok(merged[2].evidence.includes('陈博士'));
  const det3 = detectEvidenceConflicts(merged[2].evidence);
  assert.deepEqual(det3.owners, ['小王', '陈博士']);
  assert.deepEqual(det3.deadlines, ['2026/12/30前', '2027/01/03前']);
  assert.deepEqual(det3.conflictTypes, ['owner', 'dueDate']);
  // task-4 应归并文献综述提前到本周四晚上前，而 task-6（402机房）保持纯净无污染
  assert.ok(merged[3].evidence.includes('本周四晚上前'));
  assert.equal(merged[5].evidence, '下周二前要完成402机房两台主机的电源巡检和备份盘检查');

  // 2) 异常回退场景：原文明确写有“小李负责在本周四下午前...”，buildAiProposal 必须推荐小李+本周四下午前而非误报暂不指派
  const fallbackTask = {
    id: 'task-1',
    title: '完成多轮对话样本的清洗与去重',
    owner: null,
    dueDate: null,
    status: 'needs_owner',
    conflictTypes: [],
    evidence: '小李负责在本周四下午前完成多轮对话样本的清洗与去重',
    noDueDateConfirmed: false,
    ownerUnassignedConfirmed: false
  };
  const prop = buildAiProposal({
    task: fallbackTask,
    rawText: '小李负责在本周四下午前完成多轮对话样本的清洗与去重。'
  });
  assert.equal(prop.recommendedOwner, '小李');
  assert.equal(prop.recommendedDueDate, '本周四下午前');
  assert.equal(prop.ownerUnassigned, false);

  const applied = applyAiProposalToTask({ ...fallbackTask, aiProposal: prop });
  assert.equal(applied.owner, '小李');
  assert.equal(applied.dueDate, '本周四下午前');
  assert.equal(applied.ownerUnassignedConfirmed, false);
});
