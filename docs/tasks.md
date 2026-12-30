# 开发任务清单（tasks.md）

> **项目名称**：LabMinutes AI — 高校课题组会议纪要任务提取与核验系统  
> **对应选题**：选题任务书二「会议纪要管理」  
> **迭代演进**：一期（T1–T8）完成 P0 核心全栈原型；二期（T9–T11）实现本地 `Qwen3-8B` 接入与 CR-01 导出/优先级需求变更；三期（T12–T15）依据人工功能审阅精简非核心对比模块并全面修复 4 类核心缺陷。

---

## 一、开发任务分解（WBS）

| 任务 ID | 子任务名称 | 优先级 | 依赖 | 人机分工与核心交付物 | 可验证验收标准 | 状态 |
| :---: | :--- | :---: | :---: | :--- | :--- | :---: |
| **T1** | 协作规则、API 契约与架构设计 | P0 | 无 | AI 起草框架；人工锁定 `owner` 契约与修正上限 `=1`；交付 `AGENTS.md`、`docs/` | 字段契约明确，三张设计图齐全 | ✅ |
| **T2** | 项目骨架、配置与 JSON 持久化 | P0 | T1 | `package.json`、`.env.example`、`config.js`、`runStore.js` | 重启不丢历史记录，零密钥泄露 | ✅ |
| **T3** | 业务 Prompt 与多引擎调用客户端 | P0 | T2 | `meetingPrompts.js`（3 组 Prompt）、`llmClient.js` | 支持本地模型、云端 API 与离线演示/故障注入 | ✅ |
| **T4** | 五重程序硬校验引擎 | P0 | T1 | `validator.js`、`textRules.js` | 拦截 `assignee`、漏项、空数组、串用证据、无依据日期、跨句归属与隐性冲突 | ✅ |
| **T5** | 6 节点工作流编排器 | P0 | T2,T3,T4 | `orchestrator.js` | 全流程共享 1 次超时重试与 1 次修正上限；冲突统一 `P0`；无待办返回 `no_tasks` | ✅ |
| **T6** | 后端 HTTP API 与导出服务 | P0 | T2,T5 | `server.js`、`exporter.js` | 完整提供分析、确认裁决、导出 MD/CSV、历史筛选与删除、本地模型启停接口 | ✅ |
| **T7** | 本地大模型（Qwen3-8B）推理集成 | P0 | T3,T6 | `localLlamaWorker.js`、`localLlmManager.js` | Intel Arc Vulkan 加载 `Qwen3-8B-Q4_K_M.gguf`（11–16 tok/s），支持 CPU 降级 | ✅ |
| **T8** | 前端核验工作台与架构视图 | P0 | T6,T7 | `public/index.html`、`styles.css`、`app.js` | 原文高亮、人工裁决（含暂不设截止日）、原句证据选择、未保存导出保护 | ✅ |
| **T9** | 审阅整改：冲突未裁决保存保护 | P0 | T6,T8 | 修复 `PATCH /api/runs/:id/confirm` 与 `app.js` 状态保留 | 新增行不清除旧冲突；未裁决日期冲突保存后仍保持 `needs_review` | ✅ |
| **T10** | 审阅整改：离线反例与斜杠日期修复 | P0 | T4 | 修复 `splitEvidenceSegments`（仅按 `" / "` 拆分）、动作区分、去掉无待办兜底 | 通过 `2026/12/25前`、整理 vs 分析、`大家辛苦了。` 三项反例 | ✅ |
| **T11** | 审阅整改：精简移除对比评测模块 | P1 | T6,T8 | 删除 `benchmark.js` 与 `/api/compare`、`/api/benchmark` 及评测页签 | 代码与界面聚焦核心业务，旧端点返回 404 | ✅ |
| **T12** | 自动化回归与真实 Qwen3-8B 实测 | P0 | T9–T11 | `tests/workflow.test.js`、`tests/system.test.js`、`scripts/run-system-test.js`、`docs/test-report.md`、`docs/course-report.md` | 五类测试与真实 Qwen3-8B 6 组核心用例实测全部通过 | ✅ |
| **T13** | Codex 两轮审阅与工作台 HCI 升级（v0.5） | P0 | T8,T12 | `public/uiState.js`、实时运行面板、分诊栏、`<dialog>` 未保存防护、CSV 公式防护、`tests/codex-regression.test.js` | 修复 Codex 两轮共 25 项审阅意见（`R01`–`R16`、`CR01`–`CR09`） | ✅ |
| **T14** | AI 预拟方案一键拍板与长文本调优（v0.6） | P0 | T5,T13 | `buildAiProposal`、`ownerUnassignedConfirmed`、候选 Chips 点选、跨段二元组归并、本地上下文 `6144` / 超时 `150s` | 无需手填负责人即可 1 次点击拍板；600 字长纪要跨段归并精准无超时 | ✅ |
| **T15** | 跨周任务看板、成员负载与 Codex 复审（v0.7） | P1 | T6,T14 | `boardAggregator.js`、看板三列/列表双视图、`<dialog id="claimDialog">`、`409` 乐观并发保护、`tests/board.test.js` | 修复 Codex 两轮共 28 项审阅意见，全量自动化回归 **27/27** 全部通过 | ✅ |

---

## 二、依赖关系图

```mermaid
flowchart LR
    T1["T1 规则与契约"] --> T2["T2 骨架与存储"]
    T1 --> T4["T4 五重硬校验"]
    T2 --> T3["T3 Prompt与客户端"]
    T2 --> T5["T5 6节点编排器"]
    T3 --> T5
    T4 --> T5
    T5 --> T6["T6 后端API与导出"]
    T6 --> T7["T7 本地Qwen3-8B模块"]
    T7 --> T8["T8 前端工作台"]
    T8 --> T9["T9 冲突裁决保护"]
    T4 --> T10["T10 离线反例修复"]
    T8 --> T11["T11 精简对比模块"]
    T9 --> T12["T12 回归与真机实测"]
    T10 --> T12
    T11 --> T12
```
