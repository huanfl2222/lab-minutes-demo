import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig, ROOT_DIR } from '../src/config.js';
import { createAppServer } from '../src/server.js';

/**
 * 真实本地大模型（Qwen3-8B-Q4_K_M · Intel Arc Vulkan）核心业务端到端测试脚本
 * 覆盖：正常输入、斜杠日期、同名词不同动作、无待办寒暄、信息缺失、日期冲突与双重冲突
 */

const LIVE_CASES = [
  {
    id: 'LIVE-1',
    category: '正常输入（斜杠日期）',
    rawText: '小王负责在2026/12/25前提交报告。',
    expected: {
      status: 'completed',
      taskCount: 1,
      checks: [{ keyword: '报告', owner: '小王', dueDateIncludes: '2026/12/25', conflict: false }]
    }
  },
  {
    id: 'LIVE-2',
    category: '同名词不同动作',
    rawText: '小张负责整理实验数据。小李负责分析实验数据。',
    expected: {
      status: 'completed',
      taskCount: 2,
      checks: [
        { keyword: '整理', owner: '小张', dueDateIncludes: null, conflict: false },
        { keyword: '分析', owner: '小李', dueDateIncludes: null, conflict: false }
      ]
    }
  },
  {
    id: 'LIVE-3',
    category: '无待办寒暄句',
    rawText: '大家辛苦了。',
    expected: {
      status: 'no_tasks',
      taskCount: 0,
      checks: []
    }
  },
  {
    id: 'LIVE-4',
    category: '信息缺失（PPT核心验收）',
    rawText: '周五前交原型。小林负责整理访谈记录。',
    expected: {
      status: 'needs_review',
      taskCount: 2,
      checks: [
        { keyword: '原型', owner: null, dueDateIncludes: '周五', conflict: false },
        { keyword: '访谈', owner: '小林', dueDateIncludes: null, conflict: false }
      ]
    }
  },
  {
    id: 'LIVE-5',
    category: '日期冲突（审阅反例 #1）',
    rawText: '小王负责周五前交原型。原型截止时间改为周一。',
    expected: {
      status: 'needs_review',
      taskCount: 1,
      checks: [{ keyword: '原型', owner: '小王', dueDateIncludes: null, conflict: true, priority: 'P0' }]
    }
  },
  {
    id: 'LIVE-6',
    category: '双重冲突',
    rawText: '下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。',
    expected: {
      status: 'needs_review',
      taskCount: 1,
      checks: [{ keyword: '开题报告', owner: null, dueDateIncludes: null, conflict: true, priority: 'P0' }]
    }
  }
];

function evaluate(run, tc) {
  const issues = [];
  const exp = tc.expected;
  if (run.status !== exp.status) {
    issues.push(`status 预期 ${exp.status}，实测 ${run.status}`);
  }
  if (run.tasks.length !== exp.taskCount) {
    issues.push(`任务数预期 ${exp.taskCount}，实测 ${run.tasks.length}`);
  }
  if (exp.taskCount > 0 && run.metrics.evidenceMatchRate !== 1) {
    issues.push(`证据匹配率非 100%：${run.metrics.evidenceMatchRate}`);
  }
  for (const chk of exp.checks) {
    const matched = run.tasks.find(
      (t) => (t.title && t.title.includes(chk.keyword)) || (t.evidence && t.evidence.includes(chk.keyword))
    );
    if (!matched) {
      issues.push(`漏提任务「${chk.keyword}」`);
      continue;
    }
    if ((matched.owner || null) !== chk.owner) {
      issues.push(`「${chk.keyword}」owner 预期 ${chk.owner ?? 'null'}，实测 ${matched.owner ?? 'null'}`);
    }
    if (chk.dueDateIncludes === null && matched.dueDate !== null) {
      issues.push(`「${chk.keyword}」dueDate 预期 null，实测 ${matched.dueDate}`);
    } else if (chk.dueDateIncludes && (!matched.dueDate || !matched.dueDate.includes(chk.dueDateIncludes))) {
      issues.push(`「${chk.keyword}」dueDate 未包含 ${chk.dueDateIncludes}，实测 ${matched.dueDate ?? 'null'}`);
    }
    const isConflict = matched.status === 'conflict' && Boolean(matched.conflictNote);
    if (isConflict !== chk.conflict) {
      issues.push(`「${chk.keyword}」冲突判定预期 ${chk.conflict}，实测 ${isConflict}`);
    }
    if (chk.priority && matched.priority !== chk.priority) {
      issues.push(`「${chk.keyword}」priority 预期 ${chk.priority}，实测 ${matched.priority}`);
    }
  }
  return { passed: issues.length === 0, issues };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-minutes-live-v4-'));
  const cfg = { ...getConfig(), port: 0, dataDir: tmpDir, runsFile: path.join(tmpDir, 'runs.json') };
  const { server, localLlmManager } = createAppServer(cfg);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    console.log('[LiveTest] 启动本机 Qwen3-8B-Q4_K_M...');
    const st = await localLlmManager.start();
    console.log(`[LiveTest] 就绪：${st.modelName} (${st.modelSizeGB} GB) · ${st.device}`);

    const results = [];
    for (const tc of LIVE_CASES) {
      const res = await fetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `${tc.id} ${tc.category}`, rawText: tc.rawText, engine: 'local-llm' })
      });
      const run = await res.json();
      const verdict = evaluate(run, tc);
      results.push({
        id: tc.id,
        category: tc.category,
        rawText: tc.rawText,
        passed: verdict.passed,
        issues: verdict.issues,
        status: run.status,
        tasks: run.tasks,
        metrics: run.metrics,
        trace: run.trace.map((t) => `${t.node}(${t.status}): ${t.summary}`)
      });
      console.log(
        `[${tc.id}] ${verdict.passed ? 'PASS' : 'FAIL'} | status=${run.status} | tasks=${run.tasks.length} | repairs=${run.metrics.repairAttempts} | calls=${run.metrics.llmCallCount} | ${run.metrics.totalDurationMs}ms | ${run.metrics.tokensPerSecond || '-'} tok/s${verdict.issues.length ? ' | ' + verdict.issues.join('; ') : ''}`
      );
    }

    const outPath = path.join(ROOT_DIR, 'data', 'last-system-test.json');
    fs.writeFileSync(
      outPath,
      JSON.stringify({ timestamp: new Date().toISOString(), localModel: st, results }, null, 2),
      'utf-8'
    );
    console.log(`[LiveTest] 实测结果已保存：${outPath}`);
  } finally {
    localLlmManager.stop();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
