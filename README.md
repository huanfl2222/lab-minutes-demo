# LabMinutes AI — 高校课题组会议纪要任务核验与跨周追踪系统（v0.7.0）

本项目为「AI 原生 Web 全栈开发」课程设计可运行全栈原型及全套 AI 驱动开发文档，对应 **选题任务书二：会议纪要管理**。系统围绕高校课题组每周组会场景，实现从**会议纪要 6 节点 AI 核验、AI 预拟方案一键拍板**到**跨周例会行动项总看板与成员负载追踪**的完整闭环。

---

## 一、核心功能一览

1. **6 节点 AI 工作流编排 + 五重程序硬校验**：
   - `Node 1`（任务与权威原文证据识别，含跨段变更句自动归并）→ `Node 2`（按节点一权威清单提取 `owner` / `dueDate` / `priority` / `conflictNote`）→ `Node 3`（五重硬校验：字段防 `assignee` 改名、防漏项与跨任务串用证据、原文精确子串核验、归属与日期依据校验、隐性冲突拦截）→ `Node 4`（受控单次修正，上限 `1` 次）→ `Node 5`（冲突统一 `P0` + **生成 AI 决策建议层 `aiProposal`**）→ `Node 6`（JSON 持久化与指标统计）。
   - **全流程全局重试上限**：`MAX_REPAIR_ATTEMPTS <= 1`、`MAX_TIMEOUT_RETRIES <= 1`（配置层严格限定整数 `0..1`）。
2. **AI 预拟方案 + 零打字一键拍板（v0.6）**：
   - 事实层严守防幻觉底线（原文未写负责人或存在冲突时 `owner`/`dueDate` 严格留空）；
   - 建议层（`aiProposal`）自动识别后文变更指令（`改由`/`改为`/`提前到`/`顺延到`/`补充说`）推荐最新决定，对确实未指派的任务默认建议「暂不指派（待认领）」并列出本场参会人候选 Chips；
   - 用户无需手打负责人姓名，点击顶部 **「✨ 一键采纳全部 AI 建议并拍板」** 或点选候选胶囊即可归档。
3. **跨周例会任务看板 & 成员负载追踪（v0.7）**：
   - 自动聚合多场已归档（`completed`）例会任务（支持勾选预览待拍板草稿，但严禁草稿绕过拍板规则）；
   - 4 段严格互斥成员负载分布条（P0 待闭环 / 非 P0 进行中 / 非 P0 待办 / 已完成），点击成员卡片按人筛选并一键复制 `@成员` 专属提醒清单；
   - 支持**看板三列 / 紧凑列表**切换、统一 `<dialog>` 认领指派弹窗、跨视图 **「溯源原句 ↗」**（自动跳回原会议并高亮原句）及工作台保存 `409` 乐观并发防覆盖保护。
4. **三引擎无缝切换（零门槛离线可复现）**：
   - **离线规则演示引擎（`demo-mock`）**：无需下载模型、无需 API Key，解压运行 `npm start` 即可毫秒级完整演示所有业务与故障注入场景；
   - **本机大模型（`local-llm`）**：支持本机加载 `Qwen3-8B-Q4_K_M.gguf`（Intel Arc Vulkan 核显加速 / CPU 兜底），数据不出本机、零 API 成本；
   - **云端 OpenAI 兼容 API（`live-llm`）**：支持在 `.env` 配置 DeepSeek / 通义千问 / OpenAI 等兼容接口。

---

## 二、环境依赖与快速启动（无需模型即可立即体验）

> **说明**：为控制课程作业邮件压缩包体积，本提交包已排除 `node_modules/`、`models/*.gguf`（约 4.68 GB）、`.env` 及本地运行态临时数据，**所有核心源码、测试、配置模板与 7 份开发文档均完整包含**。

### 1. 环境要求
- **Node.js `>= 20.0.0`**（原生 ES Modules，核心 Web 与工作流零第三方重型框架）

### 2. 零依赖快速体验（离线演示 / 云端 API 模式）
项目核心 Web 服务与测试运行在离线/云端模式下**不强依赖本地模型权重**，解压后可直接运行：

```bash
# 1. 运行全量自动化测试（27 项，涵盖五类测试、Codex 回归与跨周看板）
npm test

# 2. 启动全栈 Web 服务
npm start
```
启动后浏览器访问：**`http://localhost:3000`**

---

## 三、可选：部署本地大模型（Qwen3-8B-Q4_K_M）

如需体验本机真实大模型推理（约 12–17 tok/s，需 16 GB+ 内存，支持核显 Vulkan 或 CPU）：

### 1. 安装本地推理运行库 `node-llama-cpp`
```bash
# 国内网络推荐使用 npmmirror 加速
npm install --registry=https://registry.npmmirror.com
```
*(若跳过此步，系统仍可在 `demo-mock` 或云端 `live-llm` 模式下完整运行全部功能。)*

### 2. 下载 GGUF 量化模型权重
从以下任一公开渠道下载 **`Qwen3-8B-Q4_K_M.gguf`**（约 4.68 GB），放入项目根目录的 `models/` 文件夹中：
- **ModelScope（国内推荐）**：https://modelscope.cn/models/Qwen/Qwen3-8B-GGUF （下载 `Qwen3-8B-Q4_K_M.gguf`）
- **Hugging Face**：https://huggingface.co/Qwen/Qwen3-8B-GGUF （下载 `Qwen3-8B-Q4_K_M.gguf`）

放置路径示例：
```text
lab-minutes-demo/
└── models/
    └── Qwen3-8B-Q4_K_M.gguf
```

### 3. 启动并加载本地模型
- 方式 A：运行 `npm start` 打开 `http://localhost:3000`，点击左侧面板 **「启动 Qwen3-8B（核显加速）」** 或 **「纯 CPU 启动」**；
- 方式 B：运行 `npm run start:local` 启动服务时自动加载模型；
- 运行本地模型端到端实测脚本：`npm run test:local-llm`。

---

## 四、环境变量配置（可选，云端 API 或自定义参数）

复制 `.env.example` 为 `.env` 按需修改（**请勿将含真实密钥的 `.env` 提交给他人**）：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3000` | Web 服务监听端口 |
| `LLM_ENGINE` | `auto` | 默认引擎（`auto` / `local-llm` / `live-llm` / `demo-mock`） |
| `LLM_API_KEY` | 空 | 云端 OpenAI 兼容 API Key（未配置时自动回退） |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | 云端 API 地址（兼容 DeepSeek / DashScope 等） |
| `LLM_MODEL` | `gpt-4o-mini` | 云端模型名称 |
| `LOCAL_LLM_MODEL_PATH` | `models/Qwen3-8B-Q4_K_M.gguf` | 本地 GGUF 模型文件路径 |
| `LOCAL_LLM_CTX_SIZE` | `6144` | 本地推理上下文长度 |
| `LOCAL_LLM_TIMEOUT_MS` | `150000` | 本地推理单次超时阈值（ms） |
| `MAX_REPAIR_ATTEMPTS` | `1` | 自动修正硬上限（程序强制约束 `0..1`） |
| `MAX_TIMEOUT_RETRIES` | `1` | 全流程超时重试硬上限（程序强制约束 `0..1`） |

---

## 五、可复现演示样例

启动服务后打开 `http://localhost:3000`，页面左侧内置 4 组常规业务场景与 4 组课程故障演练样例，也可直接粘贴以下样例验证：

1. **信息缺失核心验收例（防张冠李戴 + 一键拍板）**：
   `周五前交原型。小林负责整理访谈记录。`
   → 预期：`交原型` 的 `owner` 严格为 `null`（绝不误分给小林），AI 建议「暂不指派（待认领）」并列出参会人 `小林` 标签，1 次点击即可拍板归档。
2. **双重变更冲突例（AI 预拟最新决定）**：
   `下周三前提交开题报告，由小张负责。后来王老师补充说，开题报告改由小李负责，截止时间提前到下周一。`
   → 预期：事实层保留 `status: "conflict"`、`priority: "P0"` 与双原话；AI 建议层推荐 `小李 + 下周一`，点击「一键采纳全部 AI 建议并拍板」直接归档。
3. **跨周任务看板闭环体验**：
   连续归档 2–3 场例会后，切换到顶部 **「📊 跨周任务看板」**，即可查看成员负载堆叠条、点击成员筛选复制专属提醒清单、点击「待认领 · 点此指派」弹窗指派，以及点击「溯源原句 ↗」跳回原会议高亮原文。

---

## 六、项目目录与提交文档说明

- `AGENTS.md`：AI 编程协作规则、字段契约与修改边界
- `docs/course-report.md`：课程设计报告完整版（7 章结构）
- `docs/requirements.md`、`docs/PRD.md`、`docs/architecture.md`、`docs/api.md`、`docs/ui-design.md`、`docs/ai-design.md`、`docs/tasks.md`：全套 7 份 AI 驱动项目开发文档
- `docs/test-report.md`：自动化测试（27/27）与本地 `Qwen3-8B` 实测证据报告
- `src/`、`public/`、`tests/`、`scripts/`：全栈核心源码与自动化测试套件
