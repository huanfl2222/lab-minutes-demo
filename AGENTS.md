# AGENTS.md — AI 编程协作规则与修改边界

本项目为「AI 原生 Web 全栈开发」课程设计原型：**LabMinutes AI（高校课题组会议纪要任务提取与核验系统）**，对应选题任务书二「会议纪要管理」。

## 1. 技术栈与运行约束

- **运行时**：Node.js 20+（ES Modules，`type: "module"`），零第三方依赖，保证本地离线与打包提交可一键复现。
- **后端**：Node.js 原生 `http` 模块 + 独立工作流编排层（`src/workflow/`）+ JSON 文件持久化（`data/runs.json`）。
- **模型调用**：基于 Node.js 原生 `fetch` 对接 OpenAI 兼容 `/chat/completions` 接口（支持 DeepSeek / 通义千问 / OpenAI 等），未配置 `LLM_API_KEY` 时自动回退为本地演示引擎（`demo-mock`）。
- **前端**：原生 HTML5 + CSS3 + ES Module JavaScript（`public/`），不引入重型构建工具。
- **测试**：Node.js 内置测试运行器 `node --test`。

## 2. 目录规范

```text
lab-minutes-demo/
├── AGENTS.md                 # AI 协作规则文件（本文件）
├── README.md                 # 运行说明、环境变量与复现样例
├── package.json              # 脚本入口与项目元信息
├── .env.example              # 环境变量模板（禁止提交真实密钥）
├── docs/
│   ├── requirements.md       # 需求分析文档
│   ├── PRD.md                # 产品需求文档
│   ├── architecture.md       # 系统架构设计文档（含架构图/工作流图/时序图）
│   ├── api.md                # 接口设计文档
│   ├── ui-design.md          # 用户界面设计文档
│   ├── ai-design.md          # AI 功能设计文档
│   ├── tasks.md              # 开发任务清单（T1–T13 依赖与验收标准）
│   └── course-report.md      # 课程设计报告完整草稿（7 章结构）
├── src/
│   ├── server.js             # HTTP 服务与路由分发
│   ├── config.js             # 环境变量读取与默认配置
│   ├── prompts/              # 业务 Prompt 模板（3 组：任务提取、归属提取、单次修正）
│   │   └── meetingPrompts.js
│   ├── workflow/             # AI 工作流编排核心（6 节点 + 本地 Qwen3-8B + 导出）
│   │   ├── textRules.js      # 共享中文实体提取、动作区分、冲突检测与优先级推理
│   │   ├── localLlamaWorker.js # 本地 node-llama-cpp 推理子进程（Vulkan 核显 + JSON 语法约束）
│   │   ├── localLlmManager.js  # 本地大模型启停与健康探测管理
│   │   ├── llmClient.js      # 三引擎统一调用（本地 Qwen3-8B / 云端 API / 离线演示与故障注入）
│   │   ├── validator.js      # 五重程序校验（契约/上下游对齐/证据/归属与日期/隐性冲突）
│   │   ├── orchestrator.js   # 状态机编排、全局共享重试预算与人工路由
│   │   └── exporter.js       # Markdown / UTF-8 BOM CSV 清单导出
│   └── storage/
│       └── runStore.js       # JSON 文件持久化读写
├── public/
│   ├── index.html            # 网页交互入口
│   ├── styles.css            # 界面样式
│   └── app.js                # 前端请求、工作流轨迹渲染与人工确认交互
├── data/
│   └── .gitkeep              # 运行记录存储目录（runs.json 自动生成）
└── tests/
    └── workflow.test.js      # 五类测试自动化验证套件
```

## 3. 核心接口字段约定（严禁随意改名）

任务项（`TaskItem`）在后端返回与前端渲染中必须严格使用以下字段名：

| 字段名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | `string` | 任务唯一标识，如 `task-1` |
| `title` | `string` | 任务具体描述 |
| `owner` | `string \| null` | 负责人姓名；**严禁改名为 `assignee`**；原文未明确时必须为 `null` |
| `dueDate` | `string \| null` | 截止日期/时间表述；原文未明确时必须为 `null` |
| `priority` | `"P0" \| "P1" \| "P2"` | 任务优先级（CR-01 新增，默认 `P1`） |
| `evidence` | `string` | AI 提取项必须为会议原文精确子串（多句冲突用带空格的 `" / "` 拼接）；人工新增任务允许为空（明确不绑定原句），若绑定则必须精确命中原文 |
| `status` | `string` | `verified` / `needs_owner` / `conflict` / `manual_confirmed` |
| `conflictNote` | `string \| null` | 当同一任务存在矛盾分工或矛盾截止日期时记录双方原话 |
| `conflictTypes` | `string[]` | 冲突类型列表（`["owner"]` / `["dueDate"]` / `["owner","dueDate"]`），用于逐项核验人工裁决 |
| `noDueDateConfirmed` | `boolean` | 存在日期冲突时用户是否明确裁决为「暂不设截止日」 |
| `ownerUnassignedConfirmed` | `boolean` | 原文未指派负责人或负责人冲突时，用户是否明确拍板为「暂不指派（待认领）」 |
| `aiProposal` | `object \| null` | 仅针对待拍板项生成的 AI 决策建议（推荐负责人/日期、候选人/候选日期 Chips、置信度与理由），严格与事实层 `owner`/`dueDate` 隔离，供人工一键拍板 |
| `progress` | `"todo" \| "in_progress" \| "done"` | 跨周任务执行进度状态（默认 `"todo"`，正交于 AI 核验状态 `status`，由跨周看板流转并在工作台重保存时保留） |
| `progressUpdatedAt` | `string \| null` | 最近一次跨周看板进度变更的 ISO 时间戳 |

## 4. 修改边界与禁用操作

### 允许修改范围
- 业务 Prompt 调整：`src/prompts/meetingPrompts.js`
- 校验规则与工作流逻辑：`src/workflow/`
- 页面交互与展示：`public/`
- 测试用例与文档：`tests/`、`docs/`

### 禁用操作
1. **禁止提交真实 API Key**：严禁将 `.env` 或任何真实 `sk-...` 密钥硬编码进源码或文档。
2. **禁止绕过程序校验直出模型结果**：AI 节点输出必须经过 `validator.js` 结构检查与原文证据核对后才能落库。
3. **禁止无限重试**：模型格式/业务修正严格限制 `MAX_REPAIR_ATTEMPTS = 1`，服务超时重试严格限制 `MAX_TIMEOUT_RETRIES = 1`，超出上限必须停止调用并转人工处理。
4. **禁止模型擅自补全负责人**：原文未明确负责人时，严禁通过上下文猜测填入邻近句子的人名。

## 5. 公共接口变更流程

如需修改 `docs/api.md` 中定义的接口路径、请求参数或响应字段（例如新增字段或调整 `owner` 字段）：
1. 先更新 `docs/api.md` 并在变更记录中说明原因；
2. 同步更新 `src/workflow/validator.js` 中的 Schema 校验规则与 `public/app.js` 的字段读取；
3. 运行 `npm test` 确认全部 5 类测试回归通过后，方可合入变更。
