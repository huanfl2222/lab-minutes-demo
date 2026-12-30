import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from '../src/config.js';
import { createAppServer } from '../src/server.js';
import {
  aggregateBoardData,
  parseBoardQueryFilters,
  UNASSIGNED_OWNER_KEY
} from '../src/workflow/boardAggregator.js';
import {
  createBoardControllerState,
  mergeBoardTaskIntoRun
} from '../public/uiState.js';

async function withTempApp(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-minutes-board-'));
  const cfg = {
    ...getConfig({ MAX_REPAIR_ATTEMPTS: '1', MAX_TIMEOUT_RETRIES: '1' }),
    port: 0,
    defaultEngine: 'demo-mock',
    llmApiKey: '',
    localLlmPort: 18996,
    localLlmBaseUrl: 'http://127.0.0.1:18996/v1',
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

test('BOARD-1. 跨周多例会任务聚合、成员负载计算与筛选排序', () => {
  const runs = [
    {
      id: 'run-w1',
      title: '第 14 周例会',
      status: 'completed',
      createdAt: '2026-12-20T10:00:00.000Z',
      tasks: [
        { id: 't1', title: '完成原型', owner: '小王', dueDate: '本周五前', priority: 'P0', status: 'verified', evidence: '小王周五前完成原型', progress: 'todo' },
        { id: 't2', title: '整理数据', owner: '小王', dueDate: '本周四前', priority: 'P0', status: 'verified', evidence: '小王周四前整理数据', progress: 'in_progress' },
        { id: 't3', title: '撰写综述', owner: '小李', dueDate: '下周一前', priority: 'P1', status: 'verified', evidence: '小李下周一前撰写综述', progress: 'done' }
      ]
    },
    {
      id: 'run-w2',
      title: '第 15 周例会',
      status: 'completed',
      createdAt: '2026-12-27T10:00:00.000Z',
      tasks: [
        { id: 't1', title: '机房巡检', owner: null, ownerUnassignedConfirmed: true, dueDate: '下周二前', priority: 'P1', status: 'manual_confirmed', evidence: '下周二前机房巡检', progress: 'todo' }
      ]
    },
    {
      id: 'run-draft',
      title: '待拍板草稿例会',
      status: 'needs_review',
      createdAt: '2026-12-28T10:00:00.000Z',
      tasks: [
        { id: 't1', title: '未拍板任务', owner: null, dueDate: null, priority: 'P0', status: 'needs_owner', evidence: '未拍板任务' }
      ]
    }
  ];

  const board = aggregateBoardData(runs, {});
  assert.equal(board.summary.totalTasks, 4);
  assert.equal(board.summary.openCount, 3);
  assert.equal(board.summary.doneCount, 1);
  assert.equal(board.summary.p0OpenCount, 2);
  assert.equal(board.summary.unassignedOpenCount, 1);
  assert.equal(board.summary.meetingCount, 2);
  assert.equal(board.summary.pendingReviewRunCount, 1);
  assert.equal(board.summary.pendingReviewTaskCount, 1);

  // 小王有 2 个未闭环 P0 -> loadLevel 为 high 且排第一；待认领排末尾
  assert.equal(board.members[0].name, '小王');
  assert.equal(board.members[0].loadLevel, 'high');
  assert.equal(board.members[board.members.length - 1].key, UNASSIGNED_OWNER_KEY);

  // 按待认领筛选
  const unassignedOnly = aggregateBoardData(runs, { owner: UNASSIGNED_OWNER_KEY });
  assert.equal(unassignedOnly.tasks.length, 1);
  assert.equal(unassignedOnly.tasks[0].title, '机房巡检');

  // 开启 includePending 可预览草稿例会
  const withDraft = aggregateBoardData(runs, { includePending: true });
  assert.equal(withDraft.summary.totalTasks, 5);
});

test('BOARD-2. 看板进度流转、快速认领、未归档拦截与重保存保留进度端到端验证', async () => {
  await withTempApp(async ({ baseUrl }) => {
    // 例会 1：全自动归档 completed（2 项）
    const run1 = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '第 14 周例会',
          rawText: '小王负责在本周五前完成系统原型设计。小李负责下周一前整理用户访谈记录。',
          engine: 'demo-mock'
        })
      })
    ).json();
    assert.equal(run1.status, 'completed');

    // 例会 2：信息缺失 -> 通过暂不指派拍板归档（含 1 项待认领 + 1 项小林）
    const run2Raw = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '第 15 周例会',
          rawText: '周五前交原型。小林负责整理访谈记录。',
          engine: 'demo-mock'
        })
      })
    ).json();
    assert.equal(run2Raw.status, 'needs_review');

    // 未拍板草稿严禁通过看板进度接口修改（防绕过裁决规则）
    const blockedRes = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(run2Raw.id)}/tasks/${encodeURIComponent(run2Raw.tasks[0].id)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ progress: 'done' })
      }
    );
    assert.equal(blockedRes.status, 400);

    // 拍板归档例会 2（task-1 暂不指派）
    const run2 = await (
      await fetch(`${baseUrl}/api/runs/${encodeURIComponent(run2Raw.id)}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: [
            { ...run2Raw.tasks[0], owner: null, ownerUnassignedConfirmed: true },
            run2Raw.tasks[1]
          ]
        })
      })
    ).json();
    assert.equal(run2.status, 'completed');

    // 1) 查询跨周看板：应聚合 2 场会议共 4 项任务
    const board1 = await (await fetch(`${baseUrl}/api/board`)).json();
    assert.equal(board1.summary.totalTasks, 4);
    assert.equal(board1.summary.meetingCount, 2);
    assert.equal(board1.summary.unassignedOpenCount, 1);

    // 2) 标记例会 1 的 task-1 为进行中，再标记为完成
    const progRes = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(run1.id)}/tasks/${encodeURIComponent(run1.tasks[0].id)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ progress: 'done' })
      }
    );
    assert.equal(progRes.status, 200);
    const progData = await progRes.json();
    assert.equal(progData.task.progress, 'done');

    // 3) 在看板内快速认领例会 2 的待认领任务给「小王」
    const claimRes = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(run2.id)}/tasks/${encodeURIComponent(run2.tasks[0].id)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner: '小王', progress: 'in_progress' })
      }
    );
    assert.equal(claimRes.status, 200);
    const claimed = await claimRes.json();
    assert.equal(claimed.task.owner, '小王');
    assert.equal(claimed.task.ownerUnassignedConfirmed, false);
    assert.equal(claimed.task.progress, 'in_progress');

    // 4) 验证从核验工作台重新保存例会 1 时，不丢失看板已标记的 progress='done'
    const reconfirm = await (
      await fetch(`${baseUrl}/api/runs/${encodeURIComponent(run1.id)}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: run1.tasks, reviewerNote: '补充备注不覆盖进度' })
      })
    ).json();
    assert.equal(reconfirm.tasks[0].progress, 'done');

    // 5) 按成员筛选并导出 Markdown / CSV（含 BOM）
    const mdWang = await (await fetch(`${baseUrl}/api/board/export?format=md&owner=${encodeURIComponent('小王')}`)).text();
    assert.ok(mdWang.includes('# @小王 跨周任务提醒清单'));
    assert.ok(mdWang.includes('- [x]'));
    assert.ok(mdWang.includes('【进行中】'));

    const csvRes = await fetch(`${baseUrl}/api/board/export?format=csv`);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.equal(csvBuf[0], 0xef);
    assert.equal(csvBuf[1], 0xbb);
    assert.equal(csvBuf[2], 0xbf);
    assert.ok(csvBuf.toString('utf-8').includes('已完成'));

    // 6) 非法 progress 与不存在的任务返回 400 / 404
    const badProg = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(run1.id)}/tasks/${encodeURIComponent(run1.tasks[0].id)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ progress: 'archived' })
      }
    );
    assert.equal(badProg.status, 400);

    const notFound = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(run1.id)}/tasks/nonexistent/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ progress: 'done' })
      }
    );
    assert.equal(notFound.status, 404);
  });
});

test('BOARD-3. Codex 审阅回归（R01/R06/R07/R08/R10/R11/R12）：乐观锁防覆盖、互斥负载桶、草稿导出标识与非法参数 400', async () => {
  // R06: P0 进行中 + P1 待办 -> 互斥负载桶精确区分，不把 P1 待办误算成蓝色进行中
  const crossRuns = [
    {
      id: 'run-a',
      title: '第 14 周例会',
      status: 'completed',
      createdAt: '2026-12-20T10:00:00.000Z',
      tasks: [
        { id: 't1', title: '紧急修复', owner: '小王', dueDate: '周五前', priority: 'P0', status: 'verified', evidence: 'e1', progress: 'in_progress' },
        { id: 't2', title: '常规文档', owner: '小王', dueDate: '下周一', priority: 'P1', status: 'verified', evidence: 'e2', progress: 'todo' }
      ]
    },
    {
      id: 'run-b',
      title: '第 15 周例会',
      status: 'completed',
      createdAt: '2026-12-27T10:00:00.000Z',
      tasks: [
        { id: 't1', title: '=HYPERLINK("http://evil")', owner: '小李', dueDate: '下周二', priority: 'P2', status: 'verified', evidence: 'e3', progress: 'todo' }
      ]
    },
    {
      id: 'run-c',
      title: '待拍板草稿会',
      status: 'needs_review',
      createdAt: '2026-12-28T10:00:00.000Z',
      tasks: [
        { id: 't1', title: '草稿任务', owner: '小王', dueDate: null, priority: 'P0', status: 'conflict', evidence: 'e4', progress: 'todo' }
      ]
    }
  ];
  const agg = aggregateBoardData(crossRuns, { owner: '小王', includePending: true });
  const wang = agg.members.find((m) => m.name === '小王');
  assert.equal(wang.p0Open, 2);
  assert.equal(wang.nonP0InProgress, 0);
  assert.equal(wang.nonP0Todo, 1);
  assert.equal(wang.done, 0);
  assert.equal(wang.p0Open + wang.nonP0InProgress + wang.nonP0Todo + wang.done, wang.total);
  // R07: 过滤后精确统计小王涉及的场次（1 场已归档 + 1 场草稿），不含仅含小李的 run-b
  assert.equal(agg.filteredSummary.archivedMeetingCount, 1);
  assert.equal(agg.filteredSummary.draftMeetingCount, 1);

  // R11: 共享查询参数解析严格拦截非法枚举
  assert.equal(parseBoardQueryFilters(new URLSearchParams('priority=P9')).ok, false);
  assert.equal(parseBoardQueryFilters(new URLSearchParams('progress=invalid')).ok, false);
  assert.equal(parseBoardQueryFilters(new URLSearchParams('includePending=maybe')).ok, false);
  assert.equal(parseBoardQueryFilters(new URLSearchParams('format=pdf'), { requireFormat: true }).ok, false);

  await withTempApp(async ({ baseUrl }) => {
    // 准备一场已归档例会（含待认领任务）与一场未归档草稿例会
    const rMissing = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '版本冲突测试例会',
          rawText: '周五前交原型。小林负责整理访谈记录。',
          engine: 'demo-mock'
        })
      })
    ).json();

    const archived = await (
      await fetch(`${baseUrl}/api/runs/${encodeURIComponent(rMissing.id)}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: [
            { ...rMissing.tasks[0], owner: null, ownerUnassignedConfirmed: true },
            rMissing.tasks[1]
          ]
        })
      })
    ).json();
    const staleBaseUpdatedAt = archived.updatedAt;

    // 1) R01: 看板认领 task-1 给「小赵」，随后工作台携旧 baseUpdatedAt 保存 -> 必须返回 409 拒绝覆盖
    const claimRes = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(archived.id)}/tasks/${encodeURIComponent(archived.tasks[0].id)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner: '小赵' })
      }
    );
    assert.equal(claimRes.status, 200);

    const staleConfirm = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(archived.id)}/confirm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tasks: archived.tasks,
        baseUpdatedAt: staleBaseUpdatedAt,
        reviewerNote: '旧副本保存'
      })
    });
    assert.equal(staleConfirm.status, 409);
    const conflictBody = await staleConfirm.json();
    assert.equal(conflictBody.error, 'VERSION_CONFLICT');
    assert.equal(conflictBody.latestRecord.tasks[0].owner, '小赵');

    // 2) R08: 另起草稿会，验证 includePending=true 导出 Markdown 与 CSV 均明确标识草稿，并防公式注入
    const draftRun = await (
      await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '=SUM(A1:A2)草稿会',
          rawText: '小王负责周五前交原型。原型截止时间改为周一。',
          engine: 'demo-mock'
        })
      })
    ).json();
    assert.equal(draftRun.status, 'needs_review');

    // 未归档草稿拒绝修改 owner（R21）
    const draftOwnerBlock = await fetch(
      `${baseUrl}/api/runs/${encodeURIComponent(draftRun.id)}/tasks/${encodeURIComponent(draftRun.tasks[0].id)}/progress`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner: '小李' })
      }
    );
    assert.equal(draftOwnerBlock.status, 400);

    const mdDraft = await (await fetch(`${baseUrl}/api/board/export?format=md&includePending=true&owner=${encodeURIComponent('小赵')}`)).text();
    assert.ok(mdDraft.includes('1 场已归档例会'));
    assert.ok(!mdDraft.includes('2 场已归档例会'));

    const mdWithDraft = await (await fetch(`${baseUrl}/api/board/export?format=md&includePending=true`)).text();
    assert.ok(mdWithDraft.includes('【待拍板草稿】'));

    const csvWithDraft = await (await fetch(`${baseUrl}/api/board/export?format=csv&includePending=true`)).text();
    assert.ok(csvWithDraft.includes('会议归档状态'));
    assert.ok(csvWithDraft.includes('待拍板草稿'));
    assert.ok(csvWithDraft.includes("'=SUM(A1:A2)草稿会"));

    // 3) R10 & R11 & R12: 非法路径百分号编码、null/数组 JSON 体、空白任务 ID、非法枚举与保留名统一返回 400
    assert.equal((await fetch(`${baseUrl}/api/runs/%E0%A4%A`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/runs/${archived.id}/tasks/%20%20/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ progress: 'done' })
    })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/runs/${archived.id}/tasks/${archived.tasks[0].id}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: 'null'
    })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/runs/${archived.id}/tasks/${archived.tasks[0].id}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '[]'
    })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/runs/${archived.id}/tasks/${archived.tasks[0].id}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: '__unassigned__' })
    })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/board?priority=P9`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/board/export?format=xml`)).status, 400);
  });
});

test('BOARD-4. 前端看板纯状态协调器（R02/R03/R04/R13/R14）：复合锁、快照隔离、失效清理与安全合并', () => {
  const ctrl = createBoardControllerState();

  // R02: 复合键任务锁去重
  assert.equal(ctrl.tryLockTask('run-1', 'task-1'), true);
  assert.equal(ctrl.tryLockTask('run-1', 'task-1'), false);
  assert.equal(ctrl.isTaskLocked('run-1', 'task-1'), true);
  ctrl.unlockTask('run-1', 'task-1');
  assert.equal(ctrl.isTaskLocked('run-1', 'task-1'), false);

  // R04: 待请求筛选与已提交快照严格分离，乱序响应不覆盖最新加载
  ctrl.updateFilter({ owner: '小王' });
  assert.equal(ctrl.isStale(), true);
  assert.equal(ctrl.getCommittedFilters().owner, '');
  const tok1 = ctrl.beginLoad();
  ctrl.updateFilter({ owner: '小李' });
  const tok2 = ctrl.beginLoad();
  assert.equal(ctrl.commitLoad(tok1), false);
  assert.equal(ctrl.commitLoad(tok2), true);
  assert.equal(ctrl.getCommittedFilters().owner, '小李');
  assert.equal(ctrl.isStale(), false);

  // R13: 已删除的会议/消失的成员筛选自动检测并清理
  ctrl.updateFilter({ runId: 'run-deleted', owner: '不存在的人' });
  const changed = ctrl.reconcileAgainstBoard({
    meetings: [{ id: 'run-live' }],
    members: [{ key: '小李' }]
  });
  assert.equal(changed, true);
  assert.equal(ctrl.getPendingFilters().runId, '');
  assert.equal(ctrl.getPendingFilters().owner, '');

  // R14: 复制请求序号守卫
  const copy1 = ctrl.beginCopy('@小李 提醒清单');
  const copy2 = ctrl.beginCopy('跨周行动项清单');
  assert.equal(ctrl.isCopyCurrent(copy1), false);
  assert.equal(ctrl.isCopyCurrent(copy2), true);

  // R03 & R01-R03-REOPEN: 仅单任务合并且本地版本落后于 previousUpdatedAt 时不推进版本号，防止掩盖另一窗口并发修改；传 fullRun 时完整同步
  const staleWindowMerged = mergeBoardTaskIntoRun(
    {
      id: 'run-1',
      updatedAt: '2026-12-30T01:00:00Z',
      tasks: [
        { id: 'task-1', title: '交原型', owner: null, ownerUnassignedConfirmed: true, progress: 'todo' },
        { id: 'task-2', title: '整理访谈', owner: '小林', progress: 'todo' }
      ]
    },
    { id: 'task-2', owner: '小林', ownerUnassignedConfirmed: false, progress: 'done', progressUpdatedAt: '2026-12-30T03:00:00Z' },
    '2026-12-30T03:00:00Z',
    { previousUpdatedAt: '2026-12-30T02:00:00Z' }
  );
  // 本地仍是 01:00，另一窗口 02:00 改了 task-1 -> 不得把本地版本号误推到 03:00
  assert.equal(staleWindowMerged.updatedAt, '2026-12-30T01:00:00Z');

  const fullSynced = mergeBoardTaskIntoRun(
    staleWindowMerged,
    null,
    '2026-12-30T03:00:00Z',
    {
      fullRun: {
        id: 'run-1',
        updatedAt: '2026-12-30T03:00:00Z',
        tasks: [
          { id: 'task-1', title: '交原型', owner: '小赵', ownerUnassignedConfirmed: false, progress: 'todo' },
          { id: 'task-2', title: '整理访谈', owner: '小林', progress: 'done' }
        ]
      }
    }
  );
  assert.equal(fullSynced.updatedAt, '2026-12-30T03:00:00Z');
  assert.equal(fullSynced.tasks[0].owner, '小赵');
  assert.equal(fullSynced.tasks[1].progress, 'done');

  // R04-REOPEN & R14-REOPEN: 防抖窗口内修改筛选后旧请求提交 -> isStale 必须保持 true，且旧复制令牌立即失效
  const ctrl2 = createBoardControllerState();
  const oldLoad = ctrl2.beginLoad();
  const oldCopy = ctrl2.beginCopy('旧清单');
  ctrl2.updateFilter({ q: '原型' });
  assert.equal(ctrl2.commitLoad(oldLoad), true);
  assert.equal(ctrl2.isStale(), true);
  assert.equal(ctrl2.isCopyCurrent(oldCopy), false);

  // R05-REOPEN: 认领弹窗会话隔离（打开 A -> 取消 -> 打开 B -> A 延迟返回不得影响 B）
  const sessA = ctrl2.beginClaimSession();
  ctrl2.cancelClaimSession();
  const sessB = ctrl2.beginClaimSession();
  assert.equal(ctrl2.isClaimSessionCurrent(sessA), false);
  assert.equal(ctrl2.isClaimSessionCurrent(sessB), true);
});
