# 核心接口设计文档（api.md）

Base URL: `http://localhost:3000`  
Content-Type: `application/json; charset=utf-8`（导出接口返回 `text/markdown` 或 `text/csv`）

---

## 接口总览

| 方法 | 路径 | 用途 |
| :---: | :--- | :--- |
| `GET` | `/api/health` | 查询服务健康状态、当前引擎、本地模型状态与全局重试上限 |
| `GET` | `/api/local-llm/status` | 查询本地 GGUF 模型文件、推理设备（Vulkan/CPU）与加载状态 |
| `POST` | `/api/local-llm/start` | 启动本地 Qwen3-8B 推理子进程（支持 `{ gpuLayers: 99 \| 0 }`） |
| `POST` | `/api/local-llm/stop` | 停止本地推理子进程并释放内存 |
| `GET` | `/api/prompts` | 获取系统实际使用的 3 组业务提示词目录 |
| `POST` | `/api/analyze` | 执行 6 节点会议纪要分析与核验工作流 |
| `GET` | `/api/runs` | 查询历史运行记录列表（支持 `?status=` 筛选） |
| `GET` | `/api/runs/:id` | 查询单条运行记录详情 |
| `DELETE` | `/api/runs/:id` | 删除指定历史运行记录 |
| `PATCH` | `/api/runs/:id/confirm` | 提交人工确认/裁决后的任务清单并逐项校验冲突是否已解决 |
| `GET` | `/api/runs/:id/export` | 导出任务清单（`?format=md` 或 `?format=csv`） |

---

## 1. 执行会议纪要分析工作流

- **POST** `/api/analyze`
- **请求体**：
```json
{
  "title": "第 12 周课题组组会",
  "rawText": "周五前交原型。小林负责整理访谈记录。",
  "engine": "demo-mock",
  "simulate": {
    "invalidFormatOnce": false,
    "misassignOwnerOnce": false,
    "dropTaskAndStitchOnce": false,
    "silentConflictPickOnce": false,
    "timeoutMode": "none"
  }
}
```
  - `engine`: `"demo-mock" | "local-llm" | "live-llm" | "auto"`。
  - `rawText`: 必填，非空且长度 ≤ 10000 字符；若原文不含待办动作（如「大家辛苦了。」），返回 `status: "no_tasks"`、`tasks: []`、`metrics.evidenceMatchRate: null`。

- **响应 200 核心任务项结构（`TaskItem`）**：
```json
{
  "id": "task-1",
  "title": "交原型",
  "owner": "小王",
  "dueDate": null,
  "priority": "P0",
  "evidence": "小王负责周五前交原型。 / 原型截止时间改为周一。",
  "status": "conflict",
  "conflictNote": "截止日期存在冲突（周五前 vs 周一）...",
  "conflictTypes": ["dueDate"],
  "noDueDateConfirmed": false
}
```

---

## 2. 人工确认 / 冲突裁决保存

- **PATCH** `/api/runs/:id/confirm`
- **请求体**：
```json
{
  "tasks": [
    {
      "id": "task-1",
      "title": "交原型",
      "owner": "小王",
      "dueDate": "周一",
      "priority": "P0",
      "evidence": "小王负责周五前交原型。 / 原型截止时间改为周一。",
      "noDueDateConfirmed": false
    }
  ],
  "reviewerNote": "导师裁决最终截止日期为周一"
}
```
- **逐项裁决校验规则**：
  - 预校验每行必须为对象、非空 `title`、唯一 `id`、合法 `priority`；`noDueDateConfirmed` 与 `ownerUnassignedConfirmed` 必须严格为布尔值，且分别不得与非空 `dueDate` / 非空 `owner` 同时提交；禁止篡改既有任务权威 `evidence`，新增任务若绑定原句必须精确命中原文；失败返回 `400` 及精确 `rowIndex` 与 `field`；
  - 原任务存在 `owner` 冲突时，必须填写最终 `owner` **或** 显式传入 `ownerUnassignedConfirmed: true`（暂不指派/待认领），否则保持 `status: "conflict"`；
  - 原任务存在 `dueDate` 冲突时，必须填写最终 `dueDate` **或** 显式传入 `noDueDateConfirmed: true`（暂不设截止日），否则保持 `status: "conflict"`；双重冲突支持分步裁决并独立持久化裁决标记；若后续撤销且未填具体值，自动依据原始冲突维度恢复 `status: "conflict"`；
  - 对于无冲突但缺负责人的任务，允许传入具体 `owner` 或 `ownerUnassignedConfirmed: true` 直接拍板完成，无需强迫用户手填人名；
  - 仅当所有任务均无未裁决冲突且已明确负责人（或已拍板暂不指派）时，整单 `status` 转为 `"completed"`，否则保持 `"needs_review"`；工作台重保存时自动保留各任务在跨周看板中记录的 `progress` 与 `progressUpdatedAt`；
  - **乐观并发保护（`baseUpdatedAt`）**：客户端提交 `baseUpdatedAt` 时，若服务端记录的 `updatedAt` 已被跨周看板认领或更新，返回 `409 VERSION_CONFLICT` 及 `latestRecord`，防止工作台旧副本覆盖最新变更；同时拒绝系统保留负责人名（`__unassigned__`、`__custom__`）。
- **AI 决策建议层（`aiProposal`）**：`POST /api/analyze` 在严守事实层防幻觉底线（缺失/冲突仍为 `null`）的前提下，为每条待拍板项额外输出 `aiProposal`（含 `recommendedOwner`、`recommendedDueDate`、`ownerUnassigned`、`ownerCandidates`、`dueDateCandidates`、`confidence`、`reason`），供前端零打字一键拍板。
- **GET `/api/health`** 额外返回非敏感超时配置 `localTimeoutMs`、`cloudTimeoutMs` 及 `maxTimeoutRetries`，供前端运行进度面板动态展示。

---

## 2B. 跨周例会任务看板与进度流转（v0.7.0 新增）

- **GET** `/api/board`
  - 查询参数（严格校验，非法枚举返回 `400 BAD_REQUEST`）：
    - `owner`：成员姓名或 `__unassigned__`（筛选待认领任务）；
    - `priority`：`P0` / `P1` / `P2`；
    - `progress`：`all` / `open`（含 `todo` 与 `in_progress`）/ `todo` / `in_progress` / `done`；
    - `runId`：按来源例会筛选；
    - `q`：关键词匹配任务标题、负责人、截止日、会议标题或原句；
    - `includePending`：`true` / `false`（默认 `false`，仅聚合已归档 `completed` 会议；开启后预览待拍板草稿并标记 `isDraft: true`）。
  - 返回 `summary`（全局聚合）、`filteredSummary`（当前筛选范围精确场次与进度）、`members`（含严格互斥桶 `p0Open` / `nonP0InProgress` / `nonP0Todo` / `done` 及 `loadLevel`）、`meetings`、`tasks`。
- **PATCH** `/api/runs/:runId/tasks/:taskId/progress`
  - 请求体为非空 JSON 对象，支持更新 `progress`（`todo` / `in_progress` / `done`）与/或 `owner`（字符串或 `null`，拒绝保留标识 `__unassigned__` / `__custom__`）。
  - 仅允许对 `status === "completed"` 的已拍板归档会议执行流转与认领；未归档草稿返回 `400` 防止绕过拍板规则；非法路径百分号编码或空 `taskId` 返回 `400`，不存在返回 `404`。
- **GET** `/api/board/export?format=md|csv`
  - 复用与 `GET /api/board` 完全一致的参数校验，未知 `format` 返回 `400`；
  - Markdown 精确区分「筛选范围场次」与「全课题组总览」，包含草稿时显式标注 `【待拍板草稿】`；CSV 新增「会议归档状态」列（`已归档` / `待拍板草稿`），带 UTF-8 BOM 并对所有单元格执行公式注入防护。

---

## 3. 导出任务清单

- **GET** `/api/runs/:id/export?format=md|csv`
  - `format=md`：返回 `text/markdown; charset=utf-8`（含指标摘要、核验表、冲突项与群聊勾选列表）。
  - `format=csv`：返回 `text/csv; charset=utf-8`（带 UTF-8 BOM `0xEF 0xBB 0xBF` 兼容 Windows Excel）。

---

## 4. 统一错误处理与变更记录

- `400 BAD_REQUEST`：`rawText` 为空/超长、JSON 非法或非普通对象、URL 路径含非法百分号编码、`tasks` 非数组、非法查询/导出枚举、请求未启动的 `local-llm` 或未配密钥的 `live-llm`、对未拍板草稿调用看板进度接口。
- `404 NOT_FOUND`：记录、任务或接口不存在。
- `409 VERSION_CONFLICT`：工作台保存携带的 `baseUpdatedAt` 落后于服务端最新版本（例如跨周看板刚认领了负责人），响应附带 `latestRecord` 供前端提示刷新。
- **v0.4 变更说明**：精简移除 `/api/compare` 与 `/api/benchmark` 对比评测接口；新增 `conflictTypes`、`noDueDateConfirmed` 字段与 `no_tasks` 状态；收紧全流程共享超时重试上限与上下游任务对齐校验。
- **v0.6 变更说明**：新增 `aiProposal`（AI 决策建议层，严格与事实层隔离）与 `ownerUnassignedConfirmed`（暂不指派合法拍板态），支持本地模型拟定完整拍板方案、人工一键拍板归档。
- **v0.7 变更说明**：新增跨周例会任务看板三组接口（`GET /api/board`、`GET /api/board/export`、`PATCH /api/runs/:runId/tasks/:taskId/progress`），新增任务执行进度字段 `progress`/`progressUpdatedAt`（由跨周看板独立维护，不干扰 AI 核验校验边界）及 `409 VERSION_CONFLICT` 乐观并发保护。
