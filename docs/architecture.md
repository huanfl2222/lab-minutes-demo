# 系统架构设计文档（architecture.md）

> 本文档完整包含课程要求的三张核心设计图：**系统架构图**、**AI 工作流图**、**业务时序图**，并阐明技术选型与「模型 / 程序 / 人工」职责边界。

---

## 1. 系统架构图

```mermaid
flowchart TB
    subgraph Client["前端浏览器层 (public/)"]
        UI_WB["核验工作台<br/>(引擎切换 / 原文高亮 / AI一键拍板 / 导出保护)"]
        UI_BD["跨周任务看板<br/>(成员互斥负载 / 三列与列表 / 认领弹窗 / 溯源原句)"]
        UI_AR["提示词与架构视图"]
        UI_ST["纯状态协调模块 (uiState.js)"]
    end

    subgraph Server["后端服务层 (Node.js 20+ 原生 HTTP)"]
        API["HTTP 路由与静态托管<br/>(src/server.js)"]
        BOARD["跨周看板聚合模块<br/>(src/workflow/boardAggregator.js)"]
        EXP["清单安全导出模块<br/>(src/workflow/exporter.js)"]
    end

    subgraph Orchestration["AI 工作流编排层 (src/workflow/)"]
        ORCH["6 节点状态机编排器<br/>(orchestrator.js)"]
        PROMPT["3 组业务提示词模板<br/>(src/prompts/meetingPrompts.js)"]
        VAL["五重程序硬校验引擎<br/>(validator.js + textRules.js)"]
        CLIENT["三引擎统一调用客户端<br/>(llmClient.js)"]
        LMGR["本地大模型生命周期管理<br/>(localLlmManager.js)"]
    end

    subgraph Models["模型服务层"]
        LOCAL["本机 Qwen3-8B-Q4_K_M 推理子进程<br/>(localLlamaWorker.js · Intel Arc Vulkan)"]
        LIVE["云端 OpenAI 兼容 API（可选）"]
        MOCK["离线规则演示与故障注入引擎<br/>(demo-mock)"]
    end

    subgraph Storage["数据存储层 (src/storage/)"]
        STORE["JSON 持久化仓储<br/>(runStore.js -> data/runs.json)"]
    end

    UI_WB <-->|"REST JSON / 导出 API"| API
    UI_BD <-->|"GET /api/board & PATCH /progress"| API
    UI_AR <-->|"GET /api/prompts"| API
    UI_WB --> UI_ST
    UI_BD --> UI_ST

    API --> ORCH
    API --> BOARD
    API --> EXP
    API --> STORE
    API --> LMGR
    BOARD --> EXP

    ORCH --> PROMPT
    ORCH --> VAL
    ORCH --> CLIENT
    ORCH --> STORE
    ORCH --> LMGR

    LMGR -.->|"启停 / /health 探测"| LOCAL
    CLIENT -->|"local-llm"| LOCAL
    CLIENT -->|"live-llm"| LIVE
    CLIENT -->|"demo-mock"| MOCK
```

---

## 2. AI 工作流图（6 个实际处理节点）

```mermaid
flowchart TD
    Start(["输入：会议纪要原文 rawText"]) --> N1["Node 1 · AI 节点一<br/>职责：识别待办并锁定权威 ID 与原文子串<br/>输出：{id, title, evidence}[]"]
    N1 -->|"全局超时超限/非法输出"| FB["状态：manual_fallback<br/>停止调用，保留任务框架转人工"]
    N1 -->|"返回空数组 []"| NT["状态：no_tasks<br/>未发现待办，跳过后续节点"]
    N1 -->|"结构与原文子串合格"| N2["Node 2 · AI 节点二<br/>职责：严格按 Node 1 ID 补充 owner/dueDate/priority/conflictNote"]
    N2 -->|"全局超时超限"| FB
    N2 -->|"输出 JSON"| N3{"Node 3 · 程序五重硬校验<br/>1) JSON 与 owner 契约(禁 assignee)<br/>2) ID 与证据严格对齐 Node 1(禁漏项/串用)<br/>3) evidence 精确命中原文(不误拆 2026/12/25)<br/>4) owner 与 dueDate 均须在原证据中有依据<br/>5) 冲突不得二选一且须保留双方"}

    N3 -->|"校验通过"| N5{"Node 5 · 分支路由与优先级纠偏<br/>冲突任务统一 P0；判断缺负责人/未裁决冲突"}
    N3 -->|"校验失败 且 repairAttempts < 1"| N4["Node 4 · AI 修正节点（上限 1 次）<br/>输入：原文 + Node 1 权威清单 + 错误详情"]
    N4 -->|"再次校验"| N3
    N3 -->|"修正达上限仍失败"| FB

    N5 -->|"无缺口无冲突"| DONE["状态：completed（自动入跨周看板）"]
    N5 -->|"存在缺负责人或冲突"| REVIEW["状态：needs_review<br/>生成 aiProposal 建议供人工一键拍板"]

    DONE --> N6["Node 6 · 持久化与指标统计<br/>写入 data/runs.json"]
    NT --> N6
    REVIEW --> N6
    FB --> N6
    N6 --> End(["返回前端展示 + 人工裁决闭环"])
```

---

## 3. 业务时序图

```mermaid
sequenceDiagram
    actor User as 用户（记录员/导师）
    participant Web as 前端工作台 (app.js)
    participant API as 后端服务 (server.js)
    participant Orch as 编排器 (orchestrator.js)
    participant LLM as 模型服务 (Qwen3-8B / Mock)
    participant Val as 五重校验器 (validator.js)
    participant DB as JSON 存储 (runs.json)

    User->>Web: 输入会议原文并点击「运行工作流」
    Web->>API: POST /api/analyze {title, rawText, engine, simulate}
    API->>Orch: run(...)

    Orch->>LLM: Node 1 调用（识别任务与权威原文子串）
    LLM-->>Orch: 返回 {id, title, evidence}[]
    Orch->>Val: validateNode1Output()
    Val-->>Orch: 校验通过（若空数组则直接转 no_tasks）

    Orch->>LLM: Node 2 调用（按 Node 1 清单补充字段）
    LLM-->>Orch: 返回结构化 JSON
    Orch->>Val: validateNode2Output(raw, rawText, node1Tasks)

    alt 校验拦截（漏项/串用证据/字段改名/跨句归属/无依据日期/冲突漏报）
        Val-->>Orch: 返回错误清单 errors[]
        Orch->>LLM: Node 4 修正调用（上限 1 次，附 Node 1 清单与 errors）
        LLM-->>Orch: 返回修正后 JSON
        Orch->>Val: 复检 validateNode2Output()
        Val-->>Orch: 复检通过（或达上限保留 Node 1 清单转 manual_fallback）
    end

    Orch->>Orch: Node 5 统一冲突优先级为 P0 并判定最终状态
    Orch->>DB: Node 6 落库保存 RunRecord + Trace + Metrics
    API-->>Web: HTTP 200 JSON
    Web-->>User: 渲染 KPI、任务表、原文高亮与可展开 Trace

    opt 存在缺失负责人或未裁决冲突（needs_review）
        User->>Web: 补填 owner / 填最终日期或勾选「暂不设截止日」并保存
        Web->>API: PATCH /api/runs/:id/confirm {tasks, reviewerNote}
        API->>API: 逐项校验冲突是否已裁决（未裁决则继续保留 conflict）
        API->>DB: 持久化更新（全部处理后 status -> completed）
        API-->>Web: HTTP 200 JSON
        Web-->>User: 更新状态，允许导出最新 Markdown / CSV
    end
```

---

## 4. 技术选型与任务边界依据

- **前端与后端**：Node.js 20+ 原生 `http` + 原生 HTML/CSS/JS，结构清晰无重型构建链。
- **本机大模型推理**：通过 `node-llama-cpp` 独立子进程加载 `models/Qwen3-8B-Q4_K_M.gguf`，利用 `Intel Arc Graphics (Vulkan)` 核显卸载（支持自动降级 CPU），实现零 API 费用、数据不出本机。
- **模型 vs 程序 vs 人工边界**：模型负责自然语言语义理解与定点修复；程序负责五重硬校验、全局重试预算与状态流转；人类负责缺失信息补充与真实冲突裁决。
