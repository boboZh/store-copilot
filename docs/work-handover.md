# 人员工作交接与待办转派

> 0.2.0 普通工作交接按 [F6–F7](iam-store-rbac/06-business-flow-design.md) 和 [S5](iam-store-rbac/07-api-design.md) 执行。小程序单条转派按 F5 和 S4 执行，两者的权限与版本不可互换。

## 操作范围

PC 管理员进入「人员管理」，按姓名或门店查找原人员。每行代表一次任职和一家有效门店。无有效绑定时，未结任务或待确认巡查上的姓名快照仍可用于查找。「无有效绑定」只说明本店绑定状态，不推断账号已离职。

选择「工作交接」，核对职责、数量、门店与接收人后确认。一批只涉及一种职责，兼任执行人和复核人的任务会分别计数。人员跨店或兼任多种职责时分开办理，核对各项余量。交接不改变账号、角色或门店绑定。

| 职责 | 可交接事项 | 接收人 |
| --- | --- | --- |
| 执行任务 | TODO、IN_PROGRESS_OR_VERIFY | handover.assignee.receive 和全部执行资格 |
| 复核任务 | TODO、IN_PROGRESS_OR_VERIFY | handover.reviewer.receive 和全部复核资格 |
| 待确认巡查 | PENDING_CONFIRM | handover.inspection.receive 和接任后读取、确认及适用的评价与固定复核资格 |

微信小程序「待办」仅列出本人执行或负责复核的未闭环任务。仅在详情提供[单条转派](#小程序单条转派与延期)，没有全店转派、批量入口、成员筛选或人员交接页面。人员异常仍走 PC 工作交接。

按[业务契约 0.1.15](contracts/README.md)，合规整改交接或转派保留状态、历次证据和打回标记。待验收时由当前复核人核对最新提交，打回后由当前执行人重提。两项职责归于同一人时也要分别提交、验收，不得因换人直接完成。

## PC 交接接口

两个接口组均使用 no-store 和当前会话头。WEB Bearer 或同源 BFF Cookie 按 [S1](iam-store-rbac/07-api-design.md) 校验。读取需要 handover.preview，提交另需 handover.submit。按一个有效角色覆盖整批操作及全部来源门店，接任人按同样的单角色原则复验职责和任职。无权查看正文的交接人仅获取必要标识、职责和人选。

1. `GET /api/v1/transfers` 传 source_membership_id、store_id 和 kind。返回完整 ids 和 version。空集合不可提交。
2. `POST /api/v1/transfers` 传 version、kind、完整 ids 和 target_membership_id。返回 transferred。ids 不允许重复，顺序不限。交接一条复核任务的前提是预览范围内只有这一条。
3. 预览版本保存在按租户、操作人任职、会话、角色及版本隔离的 Redis 键中，有效期 5 分钟。提交重新核实门店、权限、接收资格、完整集合、每项状态和 revision。过期、重复、范围变化或接收人不合格返回 409，请重新预览。预览存储不可用时返回 503。若版本已消费而数据库提交失败，也需重新预览。
4. 交接写入使用可串行化事务和 `lockWorkStore`，在门店行上对 ACTIVE 状态做同值更新取得写锁。所有修改未结集合的新入口需在同一事务中遵循[门店锁约定](contracts/README.md#交接与任务权限)。巡查确认在条件更新后按契约使用 NOWAIT，不能直接沿用等待式加锁。交接只更新当前负责人和姓名快照，保留原提交人及原始输入。

## 页面联调接口

以下为页面专用接口，前缀为 `/api/v1/work`，使用服务端统一响应封装。页面接口与通用 API 分开定义。批量交接复用 [通用预览与提交规则](contracts/README.md#交接与任务权限)，页面的 version 绑定服务端保存的完整事项集合。

| 方法和路径 | 请求和响应 |
| --- | --- |
| GET /members | Web 管理员读取人员、门店、有效绑定角色和三类数量 |
| GET /handover | 查询参数 storeId、sourceMembershipId、kind，返回 count、options、version |
| POST /handover | 同一范围加 targetMembershipId、version，返回 transferred |

kind 可取 ASSIGNEE、REVIEWER 或 PENDING_INSPECTION。人员与门店使用 UUID。人员列表支持可选的 storeId、keyword（姓名或店名）、pendingOnly（true 或 false），返回 items。人员与 options 用 membershipId、name，roles 为 id、name 对象数组。

## 复核职责交接（0.1 系列历史说明，角色与人选按 F1、F5、F6 替代）

### 复核职责交接后的复盘与筹备销项

- 当前任务的复核人有该店访问权即可复盘或办理筹备复核，无额外岗位限制。交接时保留任务状态、原始期限、历次进展、提交证据和打回原因。原复核人失去该项职责后不能再复核。交接候选资格与单条转派限制保持不变。原复核人同时失去延期权限，即使是创建人。
- 接任人可在复盘日及以后填写结论并完成、延期或完成后新建下一轮。先完成旧单，再按门店查询现任店长及有效候选，复用原计划具体内容打开新建表单，重新选复盘日。无店长时仅有接单资格的管辖复核督导可默认自留，否则手选。新单由复盘人复核。取消不回滚，创建不传原计划 ID，重试复用提交标识。
- 筹备待复核时由接任复核人核对最新说明及可选照片，通过或打回。打回后由当前执行人重提。未闭环筹备也可由当前复核人直接填写说明完成或填写原因关闭。整改仍须先提交说明及照片再验收。

## 小程序单条转派与延期

小程序使用 /api/v1/actions 下的接口。取消原 /work/mine 系列页面接口提案。PC 的批量预览令牌不可用于单条转派。

1. 仅当详情 `allowed_operations` 包含 `action.transfer` 时显示「转派任务」。四类任务限 TODO 的当前执行人或复核人，同一生效角色具备 `action.read`、`action.transfer` 及完整门店范围。提报 SOP 无论单店或跨店均另验 `sop.read` 和完整来源。仅创建人不可转派。详见 [R6](store-rbac-requirements.md#单条转派执行人)。
2. `GET /api/v1/actions/{id}/transfer-options` 返回 current_assignee、assignees（人员字段为 membership_id、name）及 version。按任务执行资格筛选，排除当前执行人。允许合格复核人自留或由执行人主动转给合格复核人。无候选时不能提交。再次转派时允许选择仍合格的历史执行人。
3. 选择接收人，填写非空原因，核对原执行人和新执行人后确认。`POST /api/v1/actions/{id}/transfer` 只提交 `assignee_membership_id`、`content_text` 和原样的十进制字符串 `version`，不转成数字。预览和提交均重新核验资格。任务或人选冲突（409）时刷新后重新预览确认，权限变化先重验身份和范围。
4. 只更新执行任职、账号及姓名快照，保留复核人、期限、延期次数、状态、进展、证据和打回标记。每次转派独立记 TRANSFER。既有提醒按最新职责复验，无新增转派通知。
5. 按 canDefer 展示延期入口。仍需独立的 action.defer 权限。仅当前有本店访问权的复核人可延期未闭环整改、行动计划和筹备。POST /api/v1/actions/{id}/defer 提交更晚的 deadline_at，食安红线必填 reason。行动计划从北京时间复盘日起延期必填 review_conclusion 和 reason。首次期限不变，次数递增，记录 DEFER 前后日期与原因。交接后按当前职责重新计算权限。

### 转派提交后的页面行为

| 结果 | 小程序处理 |
|---|---|
| 返回完整详情，操作人仍为复核人 | 提示「已转派」，留在详情，刷新执行人、可用操作与日志 |
| 返回完整详情，转出人仅剩创建人身份 | 保留既有详情读权，提示成功并退出详情，刷新个人待办 |
| 返回 `{receipt_only:true, committed:true, ids:[id]}` | 确认本次写入已提交，清除旧详情和操作入口，提示成功并退出，刷新列表。失权或写后读取异常均可能触发，无须再读详情 |
| 超时或响应丢失，结果不明 | 提示核对，刷新有权读取的详情、流转记录或个人列表。回读 403 或列表无此任务均不足以判定成功或失败，不自动重发 |

退出时若没有可返回的页面（如从微信提醒直达），切回「待办」并刷新。新执行人按最新权限在个人待办看到任务。
