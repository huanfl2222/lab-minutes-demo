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
  - 仅当所有任务均无未裁决冲突且已明确负责人（或已拍板暂不指派）时，整单 `status` 转为 `"completed"`，否则保持 `"needs_review"`。
- **AI 决策建议层（`aiProposal`）**：`POST /api/analyze` 在严守事实层防幻觉底线（缺失/冲突仍为 `null`）的前提下，为每条待拍板项额外输出 `aiProposal`（含 `recommendedOwner`、`recommendedDueDate`、`ownerUnassigned`、`ownerCandidates`、`dueDateCandidates`、`confidence`、`reason`），供前端零打字一键拍板。
- **GET `/api/health`** 额外返回非敏感超时配置 `localTimeoutMs`、`cloudTimeoutMs` 及 `maxTimeoutRetries`，供前端运行进度面板动态展示。

---

## 3. 导出任务清单

- **GET** `/api/runs/:id/export?format=md|csv`
  - `format=md`：返回 `text/markdown; charset=utf-8`（含指标摘要、核验表、冲突项与群聊勾选列表）。
  - `format=csv`：返回 `text/csv; charset=utf-8`（带 UTF-8 BOM `0xEF 0xBB 0xBF` 兼容 Windows Excel）。

---

## 4. 统一错误处理与变更记录

- `400 BAD_REQUEST`：`rawText` 为空/超长、JSON 非法、`tasks` 非数组、请求了未启动的 `local-llm` 或未配密钥的 `live-llm`。
- `404 NOT_FOUND`：记录或接口不存在。
- **v0.4 变更说明**：精简移除 `/api/compare` 与 `/api/benchmark` 对比评测接口；新增 `conflictTypes`、`noDueDateConfirmed` 字段与 `no_tasks` 状态；收紧全流程共享超时重试上限与上下游任务对齐校验。
- **v0.6 变更说明**：新增 `aiProposal`（AI 决策建议层，严格与事实层隔离）与 `ownerUnassignedConfirmed`（暂不指派合法拍板态），支持本地模型拟定完整拍板方案、人工一键拍板归档。
