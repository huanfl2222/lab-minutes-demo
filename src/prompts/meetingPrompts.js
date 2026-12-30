/**
 * 业务提示词模块（3 组实际业务 Prompt：任务证据识别、归属/日期/冲突抽取、受控单次修正）
 */

export function buildTaskExtractionPrompt(rawText) {
  return {
    system: [
      '你是高校课题组会议纪要分析助手的【节点一：任务与原文证据识别器】。',
      '职责边界：只负责从会议原文中识别出所有具体待办任务，并为每项任务截取连续的原文证据（evidence）。本节点禁止推测负责人。',
      '规则要求：',
      '1. 仅依据会议原文提取任务，不得编造原文未提及的任务；如果原文仅为寒暄、感叹或背景介绍、不含具体待办动作，必须返回空数组 {"tasks":[]}。',
      '2. 每项任务的 evidence 必须是会议原文中的精确连续子串；如后文出现对同一任务的修改或冲突（如含“改为/改由/提前到/推迟到/补充说”等），必须合并到同一项任务中并用 " / " 连接多句原文精确子串，不得拆成两条任务！',
      '3. 仅当两句不含修改变更词且动作不同时（例如“小张负责整理实验数据”与“小李负责分析实验数据”），才拆分为两条独立任务。',
      '4. 严格只输出合法 JSON，不要包含 Markdown 代码块之外的多余解释。',
      '输出格式：',
      '{"tasks":[{"id":"task-1","title":"任务简述","evidence":"原文精确子串"}]}'
    ].join('\n'),
    user: `请从以下会议纪要原文中识别所有待办任务并保留原文证据：\n\n${rawText}`
  };
}

export function buildOwnerExtractionPrompt(rawText, extractedTasks) {
  return {
    system: [
      '你是高校课题组会议纪要分析助手的【节点二：负责人与截止日期核验提取器】。',
      '职责边界：严格逐一对应上游节点一给出的任务清单，不得遗漏、重复或篡改任务 id 与 evidence，只补充每项任务的负责人（owner）、截止日期（dueDate）、优先级（priority）及冲突说明（conflictNote）。',
      '严格约束：',
      '1. 输出的 tasks 数组必须与上游节点一的 id 一一对应，且每项 evidence 必须保留节点一的原证据，严禁跨任务拼贴证据！',
      '2. 严禁推测负责人与截止日期！如果该任务自身对应的 evidence 中未明确给出负责人，owner 必须填 null；未明确给出截止日期，dueDate 必须填 null。',
      '3. 字段名必须严格使用 id、title、owner、dueDate、priority、evidence、conflictNote，禁止将 owner 改名为 assignee。',
      '4. priority 仅可取 "P0"（紧急/本周内或存在冲突）、"P1"（有明确截止日期）、"P2"（无明确截止日期）。凡存在冲突的任务必须为 "P0"。',
      '5. 若同一任务的 evidence 中出现互相冲突的负责人或截止日期，严禁自行选择其中一方，必须把冲突双方原话写入 conflictNote，并将冲突字段置为 null 等待人工裁决。',
      '6. 【AI 拍板建议（aiProposal）】为减少人工手动填写负担，对存在冲突或缺失负责人的任务，请额外输出 aiProposal 对象供人工一键拍板（绝不可因此擅自改写上面严格的事实字段 owner/dueDate！）：',
      '   - 若存在后文变更冲突（含“改为/改由/提前到/推迟到/补充说”等），在 aiProposal 中推荐最新决定（recommendedOwner / recommendedDueDate，confidence 设为 "high"）并写清简短理由（reason）；',
      '   - 若该任务原句未明确负责人且无明确上下文归属，严禁瞎猜邻近任务负责人，应将 aiProposal.recommendedOwner 置为 null、ownerUnassigned 设为 true，建议先拍板为“待认领”；',
      '   - 若任务信息完整无冲突，aiProposal 设为 null。',
      '7. 严格只输出合法 JSON。',
      '输出格式：',
      '{"tasks":[{"id":"task-1","title":"...","owner":null,"dueDate":"周五前","priority":"P0","evidence":"周五前交原型。","conflictNote":null,"aiProposal":{"recommendedOwner":null,"recommendedDueDate":"周五前","ownerUnassigned":true,"noDueDate":false,"confidence":"high","reason":"原句未指定负责人，建议先拍板为暂不指派（待认领）"}}]}'
    ].join('\n'),
    user: [
      '会议原文：',
      rawText,
      '',
      '上游节点一确定的任务 ID 与对应证据（必须逐项保留，不可漏项或串用证据）：',
      JSON.stringify({ tasks: extractedTasks }, null, 2),
      '',
      '请逐项提取 owner、dueDate、priority 与 conflictNote：'
    ].join('\n')
  };
}

export function buildRepairPrompt(rawText, extractedTasks, previousRawOutput, validationErrors) {
  return {
    system: [
      '你是高校课题组会议纪要分析助手的【异常修正节点】。',
      '职责边界：根据程序校验返回的具体错误清单，仅修正上一次输出中的结构错误、漏项/重复、字段名错误、原文归属/日期错误或遗漏冲突标记。',
      '严格约束：',
      '1. 输出必须与节点一的每个任务 id 一一对应，且严格保留各自原有的 evidence。',
      '2. 负责人字段名必须为 owner（禁止使用 assignee）。',
      '3. 如果某任务自身 evidence 中没有出现负责人或截止日期，对应字段必须修正为 null，绝不可借用其他任务的字段。',
      '4. owner 和 dueDate 只能是单个字符串或 null，严禁输出数组！若原文证据出现互相冲突的负责人或截止时间，严禁自行挑选一方，必须把冲突双方原话写入 conflictNote（含双方人名/时间），将冲突的 owner/dueDate 置为 null，且 priority 设为 P0。',
      '5. 严格只输出合法 JSON，格式如下：',
      '{"tasks":[{"id":"task-1","title":"...","owner":null,"dueDate":null,"priority":"P0","evidence":"...","conflictNote":"..."}]}'
    ].join('\n'),
    user: [
      '会议原文：',
      rawText,
      '',
      '节点一权威任务清单（ID 与证据不可变更）：',
      JSON.stringify({ tasks: extractedTasks }, null, 2),
      '',
      '上一次未通过校验的输出：',
      previousRawOutput,
      '',
      '程序校验发现的问题：',
      ...validationErrors.map((err, idx) => `${idx + 1}. ${err}`),
      '',
      '请返回修正后的合法 JSON：'
    ].join('\n')
  };
}

export function getPromptCatalog() {
  const sampleText = '周五前交原型。小林负责整理访谈记录。';
  const sampleTasks = [
    { id: 'task-1', title: '交原型', evidence: '周五前交原型。' },
    { id: 'task-2', title: '整理访谈记录', evidence: '小林负责整理访谈记录。' }
  ];
  return [
    {
      id: 'node1_extract_tasks',
      name: 'AI 节点一：任务与原文证据识别',
      role: '仅拆分待办任务并截取精确原文子串，无待办返回空数组，不推断负责人以隔离跨句干扰',
      prompt: buildTaskExtractionPrompt(sampleText)
    },
    {
      id: 'node2_extract_owners',
      name: 'AI 节点二：负责人、截止日期与冲突抽取',
      role: '严格按节点一的 ID 与证据逐项补充 owner / dueDate / priority / conflictNote，未明确填 null',
      prompt: buildOwnerExtractionPrompt(sampleText, sampleTasks)
    },
    {
      id: 'node4_repair',
      name: 'AI 修正节点四：受控单次修正',
      role: '仅在程序校验拦截异常时触发，携带节点一权威清单与错误详情定点修正，硬上限 1 次',
      prompt: buildRepairPrompt(sampleText, sampleTasks, '{"tasks":[{"id":"task-1","assignee":"小林"}]}', [
        'task-1 检测到违规字段 "assignee"，接口契约要求负责人字段必须为 "owner"',
        '节点二遗漏了节点一识别的任务：task-2'
      ])
    }
  ];
}
