# Coding Agent Workflow — 异常处理规范

**版本：** v1.0

## 1. 文档目的

本文档定义 Coding Agent Workflow 执行过程中的异常处理机制，包括：

- 脚本门禁失败
- PR Review BLOCK
- Issue 误报与真实问题
- Module 测试失败
- 测试与契约发生争议
- Coder 修复失败
- Git 变更越权
- Holistic Review 失败
- 重试超限与人工介入

正常执行流程以主 Workflow 为准，本文档只定义异常分支，不重复描述正常流程。

---

## 2. 全局约束

### 2.1 契约与计划冻结

人工关卡 1 审核通过后，冻结以下内容：

- `contract.md`：需求契约
- `plan.json`：模块及 Step 执行计划
- 验收场景及验收标准

记录：
- Contract SHA-256
- Plan SHA-256
- Baseline Git Commit

执行过程中禁止 Agent 直接修改上述内容。

如果发现契约或计划存在问题：

1. 暂停当前执行流程。
2. 输出需要调整的内容及原因。
3. 由人工确认是否修改。
4. 修改后生成新的契约或计划版本。
5. 重新执行人工关卡 1。
6. 创建新的执行基准。

禁止通过修改契约来消除已有测试失败。

### 2.2 Agent 权限隔离

| Agent | 允许修改 | 禁止修改 |
|---|---|---|
| Step Coder | 当前 Step 的生产代码 | 契约、计划、测试 |
| PR Reviewer | 无，仅分析 | 所有项目文件 |
| Issue Verifier | 无，仅验证 | 所有项目文件 |
| Module Tester | 测试目录 | 生产代码、契约、计划 |
| Coder Fix | 生产代码 | 测试、契约、计划 |
| Module Holistic Review | 模块内部生产代码 | 契约、测试、公共接口 |

测试确需修正时，只允许 Module Tester 在独立的测试修复阶段修改。

### 2.3 Git 操作安全

所有门禁必须检查完整文件变更集合，包括：

- 已暂存文件
- 已修改但未暂存文件
- 新增未跟踪文件
- 删除文件
- 重命名文件

不能仅依赖 `git diff` 判断修改范围。

建议每个具有写权限的 Agent 使用独立 Git Worktree，禁止多个写入 Agent 同时操作同一个工作区。

回滚必须以当前阶段的 Checkpoint Commit 为基准，不得误删之前已经通过验收的成果。

### 2.4 重试控制

所有重试次数由外层 Orchestrator 统一维护。

Agent 不得自行重置重试计数，不得通过开启新会话规避重试限制。

---

## 3. Step 级异常处理

### 3.1 Step Coder 脚本门禁失败

触发条件：

- 契约文件被修改。
- 修改超出当前 Step 允许范围。
- 编译失败。
- Lint 失败。
- 架构规则检查失败。
- 已有快速测试失败。

处理方式：

1. 不进入 PR Reviewer。
2. 保留合法的生产代码修改。
3. 将门禁失败信息反馈给 Step Coder。
4. Step Coder 根据反馈修复。
5. 重新执行完整脚本门禁。

特殊处理：

- 如果发现契约、计划或测试被修改，立即拒绝该次越权修改。
- 如果存在无法安全恢复的工作区污染，回滚至当前 Step Checkpoint。
- 如果涉及契约调整，转人工关卡 1。

**重试上限：最多 3 次 Coding 尝试，超过后人工介入。**

### 3.2 PR Reviewer 输出 BLOCK

处理流程：

1. 不直接让 Step Coder 修改。
2. 将 BLOCK 问题交给独立会话的 Issue Verifier。
3. Issue Verifier 根据契约、当前 Diff 和 Step 目标独立验证。

处理结果：

| 验证结果 | 处理方式 |
|---|---|
| FALSE_POSITIVE | 标记误报，记录验证理由，Step 标记完成 |
| CONFIRMED | 将真实问题反馈给 Step Coder 修复 |
| UNRESOLVED | 暂停执行，人工介入 |

WARN / NIT 不阻塞 Step 完成，但必须写入 `module-debt.log`。

真实问题修复后，重新执行脚本门禁和 PR Review。

Issue Verifier 最多进行 2 轮独立验证，超过后人工介入。

### 3.3 Step 级问题修复失败

如果 Step Coder 无法根据问题完成修复：

- 保留当前执行记录。
- 保存失败 Diff 和 Reviewer 意见。
- 不允许直接标记 Step 完成。
- 超过重试上限后暂停整个 Module，等待人工决策。

---

## 4. Module 测试异常处理

### 4.1 Module Tester Gate A 失败

Module Tester 使用 `mode=write_and_run` 建立模块验收测试。

Gate A 必须检查：

1. Verdict JSON Schema 合法。
2. 相对于 `base_commit` 的完整变更集合仅包含允许的测试文件。
3. 没有修改生产代码、契约、计划和构建文件。
4. 没有新增 `@Disabled`、`.skip`、`t.Skip` 等跳过机制。
5. 没有删除已有测试。

处理方式：

- 门禁失败：回滚 Module Tester 本次非法修改，重新执行测试建立流程。
- 第一次重试仍失败：人工介入。
- 门禁通过：根据 Verdict 进入相应分支。

Gate A 重试上限：1 次。

### 4.2 Module Tester Verdict 处理

统一使用以下三种状态：

| Verdict | 含义 | 处理方式 |
|---|---|---|
| PASS | 所有验收场景通过 | 提交测试，进入 Holistic Review |
| RETRY_CODER | 测试有效，但生产代码未满足契约 | 提交测试，锁定测试基线，进入 Coder Fix |
| ESCALATE_HUMAN | 无法可靠判断或存在重大争议 | 暂停执行，人工介入 |

所有通过 Gate A 的测试提交后，都必须记录 `test_base_sha`。

对于 RETRY_CODER，即使测试当前未全绿，也必须保留这套测试作为后续生产代码修复的验收基线。

禁止 Coder 为了通过测试修改或弱化测试。

---

## 5. Coder Fix 异常处理

### 5.1 普通测试失败

Coder Fix 仅允许修改生产代码。

每轮修复：

1. 接收 Module Tester 输出的失败信息。
2. 分析失败原因。
3. 修改生产代码。
4. 提交修复结果。
5. 执行 Gate B。

Gate B 检查：

- 相对于 `test_base_sha`，变更仅包含允许的生产代码。
- 不允许修改测试、契约和计划。
- 编译通过。
- Lint 通过。
- 架构规则通过。
- `full_module_test_cmd` 全部通过。

处理结果：

| Gate B 结果 | 处理方式 |
|---|---|
| PASS | 提交生产代码，进入 Holistic Review |
| 编译 / Lint / 架构失败 | 将明确的失败信息反馈给 Coder |
| 单测 / 集成测试失败 | 调用 Module Tester `mode=rerun` 独立分析 |
| Git 变更越权 | 拒绝本次修改，恢复至修复前 Checkpoint |
| 环境故障 | 不反馈为生产代码缺陷，先处理测试环境 |

Module Tester `mode=rerun` 只负责读取测试结果、分析失败原因和生成 `coder_feedback`，不得自行修改测试。

### 5.2 测试失败分类

Module Tester 必须区分：

| Failure Type | 含义 | 后续处理 |
|---|---|---|
| PRODUCTION_DEFECT | 生产代码违反契约 | 反馈 Coder Fix |
| TEST_DEFECT | 测试本身违反契约 | 进入 DISPUTE_TEST 处理 |
| ENVIRONMENT_FAILURE | 测试环境或容器启动失败 | 环境重试或人工介入 |
| FLAKY_TEST | 测试存在偶发性失败 | 独立复现、确认稳定性 |
| UNKNOWN | 无法确定问题归属 | 人工介入 |

禁止将所有测试失败统一归因于生产代码。

Coder Fix 最多执行 3 轮，超过后人工介入。

---

## 6. DISPUTE_TEST：测试争议处理

### 6.1 触发条件

Coder 认为某条测试违反已冻结的需求契约或验收标准。

Coder 可以输出：

`DISPUTE_TEST`

但不得直接修改测试文件。

必须提供：

- 争议测试文件及测试用例。
- 对应的契约条款。
- 测试预期行为。
- Coder 认为正确的行为。
- 争议原因及证据。

### 6.2 独立复核

调用 Module Tester：

`mode=rerun`

输入：

- Coder 的争议说明。
- 当前测试文件。
- 冻结契约。
- 已有测试基线。

Module Tester 只读分析，输出以下结论：

**A. DISPUTE_ACCEPTED**

确认测试确实违反契约。

处理：

1. 进入独立的 `test-repair` 阶段。
2. 仅允许 Module Tester 修改测试文件。
3. 执行 Gate A。
4. 重新执行完整模块测试。
5. 测试全绿后提交修正后的测试。
6. 更新 `test_base_sha`。
7. 进入 Module Holistic Review。

如果测试修正后仍然发现生产代码缺陷，则重新进入 Coder Fix。

**B. DISPUTE_REJECTED**

确认测试符合契约，Coder 的质疑不成立。

处理：

1. 将验证理由及契约依据反馈给 Coder。
2. Coder 接受结论后继续正常修复。
3. 如果 Coder 仍然不接受结论，暂停并请求人工仲裁。

**C. DISPUTE_UNRESOLVED**

无法依据契约确定测试是否正确。

处理：直接人工介入。

### 6.3 争议次数限制

- 每轮 Coder Fix 最多发起一次测试争议。
- 同一测试问题不得无限重复争议。
- 争议无法达成一致时，必须人工介入。

---

## 7. Module Holistic Review 异常处理

### 7.1 Review 发现问题

Module Holistic Review 检查：

- 完整模块 Diff。
- 跨 Step 重复实现。
- 模块内部结构。
- `module-debt.log`。
- 是否存在不必要的复杂度。
- 是否存在跨模块依赖问题。

只允许修改模块内部生产代码，不得修改契约、测试、公共接口和 DTO。

### 7.2 Gate C 失败

Gate C 检查：

1. 契约和计划未被修改。
2. 测试未被删除或弱化。
3. 编译通过。
4. Lint 通过。
5. 架构规则通过。
6. 完整模块单测及 Testcontainers 测试通过。

处理方式：

**第一次失败：**

允许 Module Holistic Review 自修 1 次，然后重新执行 Gate C。

**第二次仍然失败：**

1. 回滚至进入 Holistic Review 前的 `review_base_sha`。
2. 保留之前已经通过验收的 Step 和 Module 测试成果。
3. 将本次清理失败的问题记录到 `module-debt.log`。
4. 人工确认是否接受保留原实现及相关 Debt。

**特殊情况：**

如果发现契约修改、测试删除、测试弱化或越权修改，不允许通过自修掩盖，立即回滚并人工介入。

---

## 8. 人工介入条件

出现以下任一情况，Orchestrator 必须暂停当前流程：

1. 超过对应阶段的重试上限。
2. 契约与实际需求存在冲突。
3. Issue Verifier 无法确定问题真实性。
4. Coder 与 Tester 无法就测试争议达成一致。
5. 测试环境无法正常运行。
6. Git 状态污染，无法安全回滚。
7. 出现公共接口、DTO、数据库结构等未经批准的变更。
8. 发现可能影响其他模块的架构性问题。
9. Agent 输出不符合规定格式，重试后仍无法解析。
10. 无法确定问题归属或修复方案。

人工介入时：

- 停止后续 Agent 调用。
- 保存当前工作区和 Git 状态。
- 保存当前 Diff。
- 保存 Agent 输出及失败日志。
- 保存当前 Checkpoint。
- 不自动创建 PR 或合并代码。

人工处理结果只能是：

| 人工决策 | 后续动作 |
|---|---|
| APPROVE | 接受当前结果，恢复后续流程 |
| RETRY | 指定恢复阶段，重新执行 |
| REVISE_CONTRACT | 更新契约版本，重新经过人工关卡 1 |
| DISCARD | 丢弃当前未通过验收的修改，恢复至 Checkpoint |
| ACCEPT_DEBT | 明确记录遗留问题，允许带 Debt 继续 |

---

## 9. 重试策略汇总

所有次数均由 Orchestrator 统一计数。

| 阶段 | 最大重试次数 | 超限处理 |
|---|---:|---|
| Step Coder 脚本门禁 | 3 次 Coding 尝试 | 人工介入 |
| Issue Verifier | 2 轮 | 人工介入 |
| Module Tester Gate A | 1 次 | 人工介入 |
| Module Coder Fix | 3 轮 | 人工介入 |
| DISPUTE_TEST | 每轮 Fix 最多 1 次 | 人工介入 |
| Module Holistic Review | 自修 1 次 | 回滚并人工确认 |

说明：

- 初次执行不计为重试。
- 一次完整的失败反馈及重新执行计为一轮。
- 脚本门禁失败与 LLM 重试分别记录。
- 人工介入后，只有明确批准才允许恢复执行。
- 不得通过新建会话重置原有重试计数。

---

## 10. 执行状态与日志追溯

建议维护以下文件：

### 10.1 plan.json

存储经过人工关卡 1 审核的执行计划。

冻结后只读，不存储动态执行状态。

### 10.2 workflow-state.json

记录当前工作流状态：

- current_module
- current_step
- current_phase
- step_status
- module_status
- retry_count
- base_commit
- test_base_sha
- review_base_sha
- last_verdict
- pending_human_action

由 Orchestrator 更新。

### 10.3 execution-log.jsonl

采用只追加方式记录每次执行事件。

每条记录至少包含：

- timestamp
- execution_id
- module_id
- step_id
- agent_name
- phase
- input_reference
- output_reference
- git_base_commit
- git_result_commit
- changed_files
- gate_result
- verdict
- retry_number
- error_message
- next_action

不允许 Agent 覆盖历史执行记录。

### 10.4 module-debt.log

记录所有非阻塞问题：

- 问题描述
- 来源 Step
- 发现阶段
- 严重程度
- 是否影响验收
- 是否允许延期
- 后续处理状态

---

## 11. 最终执行原则

1. **契约优先：** 所有判断以人工审核通过的契约为依据。
2. **权限隔离：** Coder 不得修改测试，Tester 不得修改生产代码。
3. **确定性优先：** 能通过脚本判断的问题不消耗 LLM。
4. **独立验证：** 发现问题后，尽量由独立会话验证，不让原 Agent 自我认定正确。
5. **有限重试：** 所有循环必须有明确上限。
6. **安全回滚：** 只回滚当前失败阶段的修改，不破坏已验收成果。
7. **完整追溯：** 每次修改、验证、回滚和人工决策都必须有记录。
8. **人工兜底：** 契约冲突、权限争议和无法确定的问题必须交由人工决策。

**核心原则：允许 Agent 自动修复，但不允许 Agent 自行改变验收标准；允许自动重试，但不允许无限循环；允许自动回滚，但不允许破坏已验收的成果。**