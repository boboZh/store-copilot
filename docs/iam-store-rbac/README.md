# 公共底座 V2 · 巡店

[设计决策及巡店改造范围](../../../iam-center/docs/iam-store-rbac/07-platform-v2-decisions.md) · [本仓进度](../../roadmap.md) · [问题与结论](../open-questions.md)

[V2 需求与验收](../../../iam-center/docs/platform-v2/01-requirements.md) · [数据库设计](../../../iam-center/docs/platform-v2/02-database.md) · [接口契约](../../../iam-center/docs/platform-v2/03-contract.md) · [开发计划与巡店切换](../../../iam-center/docs/platform-v2/04-delivery.md)

核对现行实现时按需查[权限矩阵](03-permission-matrix.md)、[会话](05-session-design.md)、[业务流程](06-business-flow-design.md)或[接口](07-api-design.md)。权限矩阵用于目录生成，接口示例用于契约测试。

## V2 执行总监与督导

[巡店首版六个角色](../../../iam-center/docs/platform-v2/01-requirements.md#巡店首版内置角色)中，执行总监与督导都按 `ORG_SUBTREE` 取本人管辖分支。授权传 `use_node_ids: []` 时自动跟随 `MANAGE`，非空时只能收窄，无管辖则没有可操作门店。门店调出后不得沿用旧范围，只有所属关系不能补足管辖。管理总部也不取得租户级配置权。

- **执行总监**沿用[现行矩阵](03-permission-matrix.md)的 26 项关联。查看接任巡查须同时满足 `inspection.received.read`、同店同单接任凭证、当前责任和有效范围。接任或转派资格不能推导出发起巡查或接单资格。
- **督导**是唯一预置 `inspection.create` 的内置模板。入口、写入、语音、离线重试均核验当前有效授权和业务条件。不能按角色名放行，也不能从另一角色借权。
- **总部运营**使用 `TENANT`，只承接[原 15 项业务管理操作](../../../iam-center/docs/platform-v2/04-delivery.md#2-巡店权限目录拆分)，由管理员显式授权。原产品管理员不自动成为持有人。

[发布及授权示例](../../../iam-center/docs/platform-v2/03-contract.md#巡店执行总监的发布与授权) · [范围联验](../../../iam-center/docs/platform-v2/04-delivery.md#执行总监范围联验)

## V2 候选资格与交班

巡店服务端按下表构造 [IAM 候选查询和复验](../../../iam-center/docs/platform-v2/03-contract.md#候选查询与资格复验)。从 `3.0.0-draft.4` 起，`candidate_scope` 必填。客户端不能自行切换策略。`purpose` 区分新业务、存量处理与历史查询，不能替代候选策略。

| 业务场景 | candidate_scope | 对候选人的要求 |
|---|---|---|
| 选择整改执行人、单条转派给新执行人 | `ALLOW_SELF` | 同一授权含 `action.read` 和 `action.rectify.execute`，覆盖主店和全部来源店。`action.transfer` 由发起方另验 |
| 选择被评价人 | `ALLOW_SELF` | 在巡查门店具备 `inspection.target.eligible`。入选不授予发起巡查或查看他人评价的权限 |
| 指定交班接收人 | `ALLOW_SELF` | 同一授权在目标店具备 `memo.handover.read` 和 `memo.handover.ack`。发起方另验 `memo.handover.assign` 和录入条件 |
| 具体任务的默认执行人、指定复核人或批量接任人 | `ALLOW_SELF` | 仅限操作已定义本人关系的职责。按任务类型核对所需操作和全部涉及门店，保存默认值及实际分派时均复验，逐单写入相应责任字段 |
| 全店兜底管理、整区代理或须代管他人数据的职责 | `EXCLUDE_SELF` | 跳过 `SELF` 授权，仍须有一条授权覆盖完整管理操作和范围。不能仅凭店员所属门店通过 |

**选人和提交**　`/candidates` 仅筛选分配前资格，候选人可离线。`SELF` 仅取直接 `BELONG` 门店，非空 `use_node_ids` 再取交集，不能借用 `MANAGE`。写入、交接或投递前按同一策略和实际单据重算 `required_operations` 与 `store_ids`，用 `/eligibility` 复验目标任职，并核对离职交接、职责冲突和单据版本。结果不完整或失效时停止该次操作。通知发送还须核收件人当前可见性。

**分配后**　业务接口按当前授权和单据责任校验。转派后旧执行人不能再凭旧关系提交，新执行人只能处理符合当前职责和状态的任务。内置店员、兼职店员均为 `OWN_STORES`，查看本人待办和执行整改仍限相应责任人。

**交班板**　列表、计数、详情及通知统一先核目标店和 `memo.handover.read`。内置店员可读所属店公共交班。自定义 `SELF` 仅可看本人发布或指定给本人的交班，包括本人发布的公共交班，不显示他人发布的公共交班。作者失去读取权后也不可见。公共交班无回执，指定交班仅仍可见且拥有 `memo.handover.ack` 的指定接收人可回执。

[旧版专项索引与进度](../archive/v1/roadmap.md)仅供追溯。旧版阶段编号与 V2 分开使用。
