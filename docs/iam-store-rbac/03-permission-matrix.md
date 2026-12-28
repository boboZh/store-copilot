# 操作权限与预置角色矩阵

2026-12-28 已确认单条转派调整，运行目录待升级。这里是 Store 目录和种子**唯一取值表**。依据 [最新裁决](../open-questions.md)、[R1–R10](../store-rbac-requirements.md)、[工作项](../product-admin-changes.md)、[历史契约](../contracts/README.md) 和当前文件。读取 [业务规则](06-business-flow-design.md) 时仍须执行本表的操作与范围约束。

## 如何读表

- 每一行是一个目录项。✓ 为赋予，— 为不赋予。五个业务列只读可复制，复制后无身份、成员、范围或委派继承。产品管理员只从 IAM 映射。其列中的 ✓ 限管理操作，不能用管理范围执行门店业务。产品管理员专属项在服务端固定校验映射身份，禁止本地授予。
- Web 指登记的后台客户端，小程序指实际业务入口，服务端对每个 HTTP、WS 和后台处理路径独立执行。资格行描述**被选择、接任或接收**，不能当作本人执行接口。判断人选时一次看该人的一个有效角色。实际办理仍看当前角色。范围符号 T 为当前租户级授权，R 为覆盖目标区域，S 为覆盖有效门店，M 为单一角色覆盖主店与全部来源，D 为授权和委派对象边界（[统一鉴权](04-authorization-design.md)）。管理停用对象可读写其状态，不能因此读取停用门店业务。所有对象均先限定租户。
- 业务前置条件固定，不能用配置取消。写入含多个字段、职责或资源须满足所有适用行，列表与详情复用同一可见性条件。提交、选人、查看、发送互不替代。查询一个业务操作的候选或预览须有该操作的权限，不能直接向它传门店或人员扩大范围。
- 路径省略 `/api/v1`。+ 表示新增，部分旧路径将更换正文或响应，详见 [接口设计](07-api-design.md)。依据列的文件相对 [server/src/modules](../../server/src/modules)，省略 .ts，同一行第二个源码名沿用前一个目录，*.spec 见 [server/test](../../server/test)。简写 C 指历史契约版本，Q 指裁决段落，SC、R 指工作项和需求。管理列统一以 R2、SC-03/08 为赋值依据，五个业务角色均不预置后台授权。业务列按有效门店绑定和现行流程可实际取得的职责还原，详见文末。

**入库规则。** clients 中 Web 记 WEB，小程序记 WECHAT_MINI，后端资格记 SERVER。下表的“Web 选人”是后台触发的后端接任资格，只记 SERVER，不给候选人 Web 操作或入口。微信订阅和微信投递均不新增独立权限。范围列是实际校验要求。对应 02 的 scope_kind，T 记 TENANT，D 记 DELEGATED，R 和 R/T 记 REGION（顶级创建特殊检查），S+R 及带 M 的记 RESOURCE。纯 S 中，门店管理、memo.create、memo.handover.assign、inspection.create、inspection.target.eligible 和 loss.alert.read 记 STORE，其余需解引用具体对象的操作记 RESOURCE，列表在同样范围内查询。delegation.update 的 configurable=false，其他操作可配置，专属流程边界仍固定。

## 单条转派目标矩阵

按 [R6](../store-rbac-requirements.md#单条转派执行人) 替换下方版本 2 的两条转派记录，其他权限行不变。目标目录共 **83 项、163 条内置关联**。按表头顺序仍为 38、17、17、24、41、26 项。转派只配置下列一项。

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `action.transfer` | 转派执行职责 | 转派与延期 | 小程序 | S/M | 同一生效角色有 action.read，当前执行人或复核人，仅 TODO。提报 SOP 另须 sop.read 和全部来源店 | — | — | — | — | ✓ | ✓ | `GET /actions/{id}/transfer-options、POST /actions/{id}/transfer` | R6、F5、S4 |

- 删除 `action.received.transfer`，不再检查同单同店 REVIEWER 交接凭证。自定义角色和委派范围中的旧码不自动换授。已有 `action.transfer` 按新规执行。[升级要求](02-database-design.md#单条转派目录升级)保留历史日志。
- 转派权不赋予接单、复核、延期或池读权。预置执行总监没有执行资格和 `sop.read`，不能仅凭转派权接单或转派提报建议。店长可通过自定义角色获得权限。候选按 [F1、F5](06-business-flow-design.md) 复验，排除当前执行人，合格复核人可自留，执行人也可主动转给合格复核人。
- 以下种子表仍供[版本 2 生成器](../../server/prisma/generate-catalog.mjs)复现现有基线。实施时须同步升级生成器与目录，不能用旧版两行判断目标权限。

## 种子表

版本 2（WX-03）生成基线共 84 项，按表头角色顺序分别配置 38、17、17、24、41、26 项，共 163 条内置关联。下方原版三项微信接收资格仅供升级核对，随目录迁移移出种子来源。按权限码去重，不把审批意见选项、接口数量或流程条件计入权限数。

### 组织与区域

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `region.read` | 查看区域树 | 组织与区域 | Web | R | 仅可见分支，路径仅作定位 | ✓ | — | — | — | — | — | `GET /regions` | organization/organization.service |
| `region.create` | 新建区域 | 组织与区域 | Web | R/T | 子区验父区，根区验租户，同级重名顺延 | ✓ | — | — | — | — | — | `POST /regions` | organization/organization.service |
| `region.update` | 修改区域资料 | 组织与区域 | Web | R | 名称及排序，不改父级或启停 | ✓ | — | — | — | — | — | `PATCH /regions/{id}` | organization/organization.controller |
| `region.status` | 启停区域 | 组织与区域 | Web | R | 核对受影响子树，刷新范围 | ✓ | — | — | — | — | — | `PATCH /regions/{id}/status` | organization/organization.controller |
| `region.delete` | 删除区域 | 组织与区域 | Web | R | 无下级、门店及授权或委派引用 | ✓ | — | — | — | — | — | `DELETE /regions/{id}` | organization/organization.service |

### 门店

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `store.read` | 门店列表与数量 | 门店 | Web | S | 组织页含停用记录，业务选店另过滤 | ✓ | — | — | — | — | — | `GET /stores` | organization/organization.service |
| `store.create` | 新建门店 | 门店 | Web | R | 目标区归属、店码租户唯一，无需已有店 | ✓ | — | — | — | — | — | `POST /stores` | organization/organization.service、R1 |
| `store.update` | 修改资料和生命周期 | 门店 | Web | S | 剔除启停和区域，留前后值 | ✓ | — | — | — | — | — | `PATCH /stores/{id}` | organization/organization.controller |
| `store.status` | 启停门店 | 门店 | Web | S | 状态独立写入，刷新范围 | ✓ | — | — | — | — | — | `PATCH /stores/{id}/status` | organization/organization.controller |
| `store.move` | 门店调区 | 门店 | Web | S+R | 旧店及目标区域均受控，重新展开范围 | ✓ | — | — | — | — | — | `PATCH /stores/{id}/region` | organization/organization.service |
| `store.default.read` | 查看默认责任人 | 门店 | Web | S | 两字段实时判定，保留失效快照 | ✓ | — | — | — | — | — | `+GET /stores/{id}/defaults` | SC-09/18/20 |
| `store.default.update` | 选人、替换或清空默认人 | 门店 | Web | S | 各字段按适用类型并集，非空复核资格 | ✓ | — | — | — | — | — | `+GET /stores/{id}/candidates、PUT /stores/{id}/defaults` | R4、AC36/37 |

### 人员与授权

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `member.read` | 搜索有效企业成员 | 人员与授权 | Web | D | 当前企业个人成员，不用历史目录判资格 | ✓ | — | — | — | — | — | `GET /members` | members/member-directory、SC-20 |
| `grant.read` | 查看授权与范围 | 人员与授权 | Web | D | 按关联成员、角色和可见范围裁剪 | ✓ | — | — | — | — | — | `+GET /grants` | members/members.service、SC-04 |
| `grant.create` | 分配角色 | 人员与授权 | Web | D | 角色可分配，成员可用，全部目标范围在界内 | ✓ | — | — | — | — | — | `+POST /grants` | R2、SC-17 |
| `grant.update` | 调整授权范围 | 人员与授权 | Web | D | 按修改前后完整范围核对，不替换成员或角色 | ✓ | — | — | — | — | — | `+PUT /grants/{id}` | R2、SC-04 |
| `grant.revoke` | 撤销授权 | 人员与授权 | Web | D | 仅可管理的分配，撤销不转派任务 | ✓ | — | — | — | — | — | `+DELETE /grants/{id}` | R2、SC-08 |

### 角色权限

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `role.read` | 查角色、目录与配置 | 角色权限 | Web | D | 只展示可见定义，人员明细另验授权读取 | ✓ | — | — | — | — | — | `+GET /permissions、GET /roles、GET /roles/{id}` | R2、SC-07 |
| `role.create` | 创建自定义角色 | 角色权限 | Web | D | 受委派者受新建边界限制，不自动获权 | ✓ | — | — | — | — | — | `+POST /roles` | R2 |
| `role.copy` | 复制业务角色 | 角色权限 | Web | D | 校验可复制来源、目标与完整权限集，禁止复制管理身份 | ✓ | — | — | — | — | — | `+POST /roles/{id}/copy` | R2、AC29 |
| `role.update` | 修改自定义角色资料 | 角色权限 | Web | D | 禁本人持有或跨区共享的受托修改 | ✓ | — | — | — | — | — | `+PATCH /roles/{id}` | R2 |
| `role.disable` | 停用或启用自定义角色 | 角色权限 | Web | D | 同样检查所有受影响者及委派边界 | ✓ | — | — | — | — | — | `+PATCH /roles/{id}` | R2、SC-08 |
| `role.delete` | 删除自定义角色 | 角色权限 | Web | D | 按 04 排除本次必要 MANAGE 边，其余有效引用须先处理，保留历史与审计 | ✓ | — | — | — | — | — | `+DELETE /roles/{id}` | R2、SC-26 |
| `role.permissions.update` | 修改角色权限 | 角色权限 | Web | D | 可管理、差异可授予、影响范围合法 | ✓ | — | — | — | — | — | `+PUT /roles/{id}/permissions` | R2、AC25/26 |
| `delegation.update` | 配置委派 | 角色权限 | Web | T | 仅当前产品管理员，可分配、可管理和可授予集合分开 | ✓ | — | — | — | — | — | `+PUT /roles/{id}/delegation` | R2、AC26 |

### 工作交接

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `handover.preview` | 查人员、余量与接任候选 | 工作交接 | Web | S/M | 含无绑定原关系，不含业务正文，按店和职责整批 | ✓ | — | — | — | — | — | `GET /work/members、GET /work/handover、GET /transfers` | transfers/transfer-people.service、C0.1.6 |
| `handover.submit` | 执行整批交接 | 工作交接 | Web | S/M | 凭有效预览，核对完整集合与接任人，禁止部分提交 | ✓ | — | — | — | — | — | `POST /work/handover、POST /transfers` | transfers/transfers.service |

### 离职

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `departure.preview` | 预览离职或检索原关系 | 离职 | Web | T | 按关系与历史姓名检索全部职责及授权 | ✓ | — | — | — | — | — | `+GET /departures` | R8/9、SC-21/22 |
| `departure.start` | 开始办理离职 | 离职 | Web | T | 锁原关系，冻结新派入，复用交接和默认人操作 | ✓ | — | — | — | — | — | `+POST /departures` | R8、AC10 |
| `departure.complete` | 完成离职 | 离职 | Web | T | 余项为零，撤销本地授权并停用，同事务审计 | ✓ | — | — | — | — | — | `+POST /departures/{id}/complete` | R8/9、AC09 |

### 标签字典

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `tag.read` | 查看管理字典 | 标签字典 | Web | T | 仅本企业，含状态及提示词，区别填报用字典 | ✓ | — | — | — | — | — | `GET /tags` | tags/tags.service |
| `tag.create` | 新增标签 | 标签字典 | Web | T | 对应大类，保留名称及启用数限制 | ✓ | — | — | — | — | — | `POST /tag-items` | tags/tags.service |
| `tag.update` | 修改标签 | 标签字典 | Web | T | 系统其他不可改名，计损限普通报损类 | ✓ | — | — | — | — | — | `PATCH /tag-items/{id}` | tags/tags.service |
| `tag.status` | 启停标签 | 标签字典 | Web | T | 其他不可停，启用重查分类上限 | ✓ | — | — | — | — | — | `PATCH /tag-items/{id}` | tags/tags.service |
| `keyword.read` | 查看自由词频次 | 标签字典 | Web | T | 只查待处理，频次降序及稳定翻页 | ✓ | — | — | — | — | — | `GET /free-keywords` | tags/tags.service |
| `keyword.promote` | 自由词转标签 | 标签字典 | Web | T | 同验新增条件与创建权限，转正只一次 | ✓ | — | — | — | — | — | `POST /free-keywords/{id}/promote` | tags/tags.service |

### 规则配置

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `rule.read` | 查看企业规则 | 规则配置 | Web | T | 各阈值与启用上限独立于门店 | ✓ | — | — | — | — | — | `GET /rules` | tenant-rules/rules |
| `rule.update` | 保存企业规则 | 规则配置 | Web | T | 六项正整数，标签最多20，调低不越已有用量 | ✓ | — | — | — | — | — | `PUT /rules` | tenant-rules/rules、AC24 |

### 记事与交班

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `memo.create` | 提交记事 | 记事与交班 | 小程序 | S | 本人填报，指定交班对象另验资格，原文图片按键去重 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `POST /memos` | memos/memos.service |
| `memo.own.read` | 查看本人记事 | 记事与交班 | 小程序 | S | 本人原文原图、处理进度和非交班卡，含其他 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `GET /memos、GET /memos/{id}` | memos/memo-reader |
| `memo.managed.read` | 查看门店管理卡 | 记事与交班 | 小程序 | S | 除交班和其他外的A轨卡，不含他人原文原图 | — | — | — | ✓ | ✓ | — | `GET /memos、GET /memos/{id}` | permissions/store-access.service |
| `memo.handover.read` | 查看交班板 | 记事与交班 | 小程序 | S | 只看HANDOVER，作者也受限 | — | ✓ | ✓ | ✓ | — | — | `GET /memos、GET /memos/{id}` | permissions/store-access.service |
| `memo.handover.assign` | 指定交班接收人 | 记事与交班 | 小程序 | S | 提交人有A轨录入权，接收人须满足交班查看和回执能力 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `GET /stores/{id}/handover-options、POST /memos` | inspections/inspection-access、memos/memos.service |
| `memo.handover.ack` | 标记交班已阅 | 记事与交班 | 小程序 | S | 本人是指定接收人且仍能看，公共交班无回执 | — | ✓ | ✓ | ✓ | — | — | `POST /memo-cards/{id}/ack` | memos/memos.service、C0.1.9 |
| `memo.card.create` | 手动归类或补卡 | 记事与交班 | 小程序 | S | 作者且非解析中，手工交班另需交班可见 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `POST /memos/{id}/cards` | memos/memos.service |
| `memo.convert` | 确认转待办 | 记事与交班 | 小程序 | S | 设备、筹备或客诉卡可见，直接任务唯一，双人选复验 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `GET /memo-cards/{id}/action-options、POST /memo-cards/{id}/actions` | memos/memo-actions、R5 |

### 巡查与评价

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `inspection.create` | 发起巡查 | 巡查与评价 | 小程序 | S | 本人提交，原始方式和原提交人不可改 | — | — | — | — | ✓ | — | `POST /inspections` | inspections/inspections.service |
| `inspection.read` | 查看负责的巡查与汇总 | 巡查与评价 | 小程序 | S | 本人当前负责，含接任，按同一谓词取待确认数 | — | — | — | — | ✓ | — | `GET /inspections、GET /inspections/{id}、GET /inspections/pending-confirm-summary` | inspections/inspection-reader |
| `inspection.received.read` | 查看接任巡查与汇总 | 巡查与评价 | 小程序 | S | 本人当前负责且有同店同单接任凭证 | — | — | — | — | — | ✓ | `GET /inspections、GET /inspections/{id}、GET /inspections/pending-confirm-summary` | inspections/inspection-access、inspection-review.spec |
| `inspection.card.create` | 人工补巡查卡 | 巡查与评价 | 小程序 | S | 有本单读取资格，失败或待确认，本次现场图 | — | — | — | — | ✓ | ✓ | `POST /inspections/{id}/cards` | inspections/inspection-editor |
| `inspection.card.update` | 编辑待确认卡 | 巡查与评价 | 小程序 | S | 有本单读取资格，草拟派单不创建任务 | — | — | — | — | ✓ | ✓ | `PATCH /inspections/{id}/cards/{cardId}、POST /inspections/{id}/cards/{cardId}` | inspections/inspection-editor、C0.1.13 |
| `inspection.card.discard` | 剔除误拆卡 | 巡查与评价 | 小程序 | S | 有本单读取资格，仅待确认，保留原快照 | — | — | — | — | ✓ | ✓ | `PATCH /inspections/{id}/cards/{cardId}、POST /inspections/{id}/cards/{cardId}` | inspections/inspection-editor |
| `inspection.evaluate` | 选择及确认评价对象 | 巡查与评价 | 小程序 | S | 有本单读取资格，设置或变更多人须另验卡片写权 | — | — | — | — | ✓ | ✓ | `GET /inspections/{id}/people、卡片写入、POST /inspections/{id}/confirm` | inspections/inspection-editor、R6 |
| `inspection.target.eligible` | 被评价资格 | 巡查与评价 | 小程序 | S | 候选本人有效，独立于任务执行与当前在线状态 | — | ✓ | ✓ | ✓ | — | — | `GET /inspections/{id}/people、保存、确认、AI` | inspections/inspection-access、AC34 |
| `inspection.confirm` | 确认巡查及下发 | 巡查与评价 | 小程序 | S | 有本单读取资格，待确认，逐卡复验并整单提交 | — | — | — | — | ✓ | ✓ | `GET /inspections/{id}/people、POST /inspections/{id}/confirm` | inspections/inspection-confirmation、R5/6 |

### 首页与待办

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `action.read` | 查看本人待办、详情和日志 | 首页与待办 | 小程序 | S/M | 列表限本人执行或复核的未结项，详情及日志另含创建人 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `GET /actions、GET /actions/{id}、GET /actions/{id}/logs` | actions/action-page、action-reader |
| `action.attention.read` | 需我处理和跟进中 | 首页与待办 | 小程序 | S | 仍限本人执行或复核，过滤SOP，按期限及待审状态分组 | — | — | — | — | ✓ | — | `GET /actions?view=ATTENTION、GET /actions?view=FOLLOWING` | actions/action-page |

### 整改

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `action.rectify.execute` | 提交整改 | 整改 | 小程序 | S | 当前执行人，TODO，照片及说明 | — | ✓ | ✓ | ✓ | ✓ | — | `POST /actions/{id}/submit-verify` | actions/verification、C0.1.15 |
| `action.rectify.review` | 验收通过或打回 | 整改 | 小程序 | S | 当前复核人，待验收且有最新提交，必填意见或原因 | — | — | — | ✓ | ✓ | ✓ | `POST /actions/{id}/approve、POST /actions/{id}/reject` | actions/verification、memos/memo-people、R4 |

### 新店筹备

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `action.prep.execute` | 提交筹备结果 | 新店筹备 | 小程序 | S | 当前执行人，TODO，说明必填照片可选 | — | ✓ | ✓ | ✓ | ✓ | — | `POST /actions/{id}/submit-prep` | actions/verification、C0.1.17 |
| `action.prep.review` | 复核通过或打回 | 新店筹备 | 小程序 | S | 当前复核人，待复核且有最新提交，必填意见或原因 | — | — | — | ✓ | ✓ | ✓ | `POST /actions/{id}/approve、POST /actions/{id}/reject` | actions/verification、memos/memo-people、C0.1.17 |
| `action.prep.complete` | 直接完成筹备 | 新店筹备 | 小程序 | S | 当前复核人，未闭环，说明必填 | — | — | — | ✓ | ✓ | ✓ | `POST /actions/{id}/complete` | actions/verification、C0.1.17 |
| `action.prep.close` | 关闭筹备 | 新店筹备 | 小程序 | S | 当前复核人，未闭环，原因必填 | — | — | — | ✓ | ✓ | ✓ | `POST /actions/{id}/close` | actions/verification、C0.1.17 |

### 行动计划

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `action.plan.execute` | 承担计划执行资格 | 行动计划 | 小程序 | S | 接单人须同角色可追加进展，排除仅接任复核者 | — | ✓ | ✓ | ✓ | ✓ | — | `GET /stores/{id}/action-plan-options、巡查及转派候选` | inspections/inspection-access、C0.1.17 |
| `action.plan.progress` | 追加计划进展 | 行动计划 | 小程序 | S | 当前执行或复核人，未闭环，进展文字非空 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `POST /actions/{id}/progress` | actions/actions.service、C0.1.17 |
| `action.plan.review` | 复盘并完成 | 行动计划 | 小程序 | S | 当前复核人，到复盘日且未闭环，结论非空 | — | — | — | — | ✓ | ✓ | `POST /actions/{id}/complete` | actions/verification、C0.1.17 |
| `action.plan.create` | 新建下一轮 | 行动计划 | 小程序 | S | 本店计划复核人含已完成，本人复核新计划，显式选执行人 | — | — | — | — | ✓ | ✓ | `GET /stores/{id}/action-plan-options、POST /actions` | actions/action-plan、R6 |

### 转派与延期

> 下面两条转派记录仅供版本 2 生成与迁移核对，已由[单条转派目标矩阵](#单条转派目标矩阵)替代。延期行继续有效。

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `action.transfer` | 转派执行职责 | 转派与延期 | 小程序 | S/M | 仅版本 2 历史条件，当前复核人且未闭环。新规则见上方目标矩阵 | — | — | — | — | ✓ | — | `GET /actions/{id}/transfer-options、POST /actions/{id}/transfer` | actions/responsibility、C0.1.16 |
| `action.received.transfer` | 接任后转派执行职责 | 转派与延期 | 小程序 | S/M | 仅版本 2 历史条件，须本单复核接任凭证。升级时删除此项 | — | — | — | — | — | ✓ | `GET /actions/{id}/transfer-options、POST /actions/{id}/transfer` | actions/responsibility、C0.1.16 |
| `action.defer` | 延期 | 转派与延期 | 小程序 | S | 当前复核人，未闭环且非SOP，保留首次期限 | — | — | — | ✓ | ✓ | ✓ | `POST /actions/{id}/defer` | actions/responsibility、C0.1.18 |

### 交接接收资格

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `handover.assignee.receive` | 接收整批执行职责 | 交接接收资格 | Web 选人 | S/M | 排除原关系，逐任务再验执行资格和完整门店范围 | — | — | — | ✓ | ✓ | — | `GET /transfers、POST /transfers、GET /work/handover、POST /work/handover` | transfers/transfer-people.service、Q旧M3-S05 |
| `handover.reviewer.receive` | 接收整批复核职责 | 交接接收资格 | Web 选人 | S/M | 排除原关系，逐任务再验复核资格和完整门店范围 | — | — | — | — | ✓ | ✓ | `GET /transfers、POST /transfers、GET /work/handover、POST /work/handover` | transfers/transfer-people.service、Q旧M3-S05 |
| `handover.inspection.receive` | 接收待确认巡查 | 交接接收资格 | Web 选人 | S | 排除本批当前转出关系，交接后可读、可确认本单 | — | — | — | — | ✓ | ✓ | `GET /transfers、POST /transfers、GET /work/handover、POST /work/handover` | transfers/transfer-people.service、C0.1.12 |

### 建议池与统计

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `sop.task.receive` | 承担建议执行资格 | 建议池与统计 | 小程序 | S/M | 巡查直接生成限单店，提报建议另验全部来源及池读权 | — | ✓ | ✓ | ✓ | ✓ | — | `POST /inspections/{id}/confirm、POST /sop/promote、POST /actions/{id}/transfer、POST /transfers、POST /work/handover` | actions/action-page、inspections/inspection-access |
| `sop.read` | 查建议池与历史 | 建议池与统计 | 小程序 | M | 全部来源可见，不含原证据，通用入口仍验任务职责 | — | — | — | — | ✓ | — | `GET /sop/suggestions、关联字段` | sop/scope、sop/suggestions、C0.1.19 |
| `sop.frequency.read` | 统计高频事件 | 建议池与统计 | 小程序 | M | 按授权范围计算暂停边界，去重客诉与整改 | — | — | — | — | ✓ | — | `GET /sop/high-frequency-alerts、详情命中位` | sop/frequency、sop/detail |
| `sop.promote` | 提报单条或高频建议 | 建议池与统计 | 小程序 | M | 单条原资源可见，高频核对集合版本，提报者兼两责 | — | — | — | — | ✓ | — | `POST /sop/promote` | sop/promotion、R6 |
| `sop.review` | 回填评审结果 | 建议池与统计 | 小程序 | M | 当前复核人，未闭环，采纳或不采纳均须意见 | — | — | — | — | ✓ | — | `POST /sop/{id}/review` | sop/suggestions、C0.1.19 |
| `sop.export` | 导出摘要或文件 | 建议池与统计 | 小程序 | M | 逐项复验建议可见性，整批拒绝越界，下载时复验 | — | — | — | — | ✓ | — | `POST /sop/export、文件读取` | sop/export、SC-12 |

### AI与提醒

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `memo.ai.retry` | 重试记事解析 | AI与提醒 | 小程序 | S | 本人原单，仅失败，按重试轮次防重 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `POST /memos/{id}/retry` | memos/memos.service |
| `inspection.ai.retry` | 重试巡查解析 | AI与提醒 | 小程序 | S | 当前负责且仍具发起和本人巡查读取能力，仅失败 | — | — | — | — | ✓ | — | `POST /inspections/{id}/retry` | inspections/inspections.service、C0.1.12 |
| `loss.alert.read` | 查看报损预警 | AI与提醒 | 小程序 | S | 管理卡可见，按门店统计不同报损卡 | — | — | — | — | ✓ | — | `GET /me、LOSS_FREQ_ALERT` | notifications/memo-alerts、C0.1.10 |
| `notification.read` | 查看站内消息与未读数 | AI与提醒 | 小程序 | S/M | 本人接收，按场景、职责、原业务可见性过滤 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `GET /notifications` | notifications/notifications.controller、SC-13 |
| `notification.mark` | 标为已读 | AI与提醒 | 小程序 | S/M | 仅自己可见消息，重复操作幂等 | — | ✓ | ✓ | ✓ | ✓ | ✓ | `POST /notifications/{id}/read` | notifications/notifications.controller |

## 不单列权限的入口

下表中的填报字典、首页、语音、附件等不是隐式放行点。写入不等于可读详情，写后只读回有权字段或 07 S1 最小回执。每个具体请求仍须通过身份、产品资格、会话及下表所列条件。依赖型入口不产生独立授权，不可绕过主体操作。对应 [业务流程](06-business-flow-design.md) F1–F9。

| 入口与原接口 | 复用操作和范围 | 依据与变动 |
|---|---|---|
| Web 首页、菜单、快捷入口 | `GET /stores`、`/grants`、`/tags`、`/work/members` 各自读权，按过滤后结果统计，活跃人数按关系去重 | admin-web/src/pages/home/index.vue 的四个 Promise 分开控制，保留已有无绑定未结工作视图，不根据未绑定推断离企，不新增异常离职提醒 |
| 小程序首页、我的、历史和门店视角 | 首页按 action.read、action.attention.read、两种巡查读取、memo 各读权、loss.alert.read 和 notification.read 单独加载。角色名称只供显示 | miniapp/src/pages/home/、pages/mine/、pages/report/progress.ts。无权不发请求，失权清数据 |
| 个人会话、切企、角色选择与退出 | `GET /me`、`PUT /me/role`、`POST /me/close-context` 和 BFF 的 login、callback、invitation、session、tenants、switch-tenant、logout，按[会话协议](05-session-design.md)复核本人，不向角色候选暴露其他角色数据 | auth/me.controller、bff.controller。基础档案允许空工作台。健康探针、开发 test-phone 和 voice-poc 不属于产品权限 |
| 填报字典 | `GET /report/tags` 仅验证本产品有效身份与当前租户，筛选轨道和启用项，仅返回分类及标签 ID、名称、分类码。无门店要求，无提示词 | inspections/inspections.controller、Q 旧 M2-S08，区别 Web 管理字典 |
| 统一授权 | 旧 `GET /user-store-roles、POST /user-store-roles`、`PATCH /user-store-roles/{id}` 和 `GET /supervisor-scopes、POST /supervisor-scopes`、`DELETE /supervisor-scopes/{id}` 退出，分别改用 grant.read/create/update/revoke 与区域和门店范围 | members/members.controller，旧绑定启停不保留兼容端点 |
| 候选与二次确认 | `GET /stores/{id}/candidates` 按用途验 store.default.update 或记事、巡查来源操作及范围。四类生单均须 `POST /confirmations` 并在目标 POST 复验同一操作 | R3–R6，AC38。确认只用于新待办，交接、转派保留各自预览 |
| 语音、AI、离线 | `WS /voice/stream`、重连、队列创建与恢复、首次解析和回写按 memo.create 或 inspection.create，计划语音按 action.plan.progress 或 action.plan.review，重试须原操作与对应 retry | voice/voice-gateway、ai/ai-context、miniapp/src/pages/todo/ProgressEditor.vue。禁止只凭任意门店开通 |
| 图片上传和引用 | `POST /files/presign`、实际绑定均验目标门店、操作和提交者。记事/巡查创建、记事转单、下一轮计划、整改及筹备提交、允许传图的完成操作分别复用对应写权 | files/files.service、actions/verification、memos/memo-actions。巡查卡片仅能选本单现场图 |
| 附件、缩略图、日志图、导出读回 | `GET /files/{ref}` 按原资源：本人记事、本人负责巡查或有凭证的接手、参与任务、全部来源可导出建议。下载重验同一范围 | files/files.service、actions/action-reader、sop/export。不能用对象键作为授权 |
| 通知生成、订阅申请和投递 | 站内依实际职责和原单可见权，交班指定接收、食安客诉管理卡、报损预警各走对应资格。全员统一申请三模板，申请不依赖任务。微信投递限三类事件，核对同一有效角色的职责权限、原单可见性、全部来源门店、意愿、绑定与时段，独立于站内读权。见 F9 | notifications/、miniapp/src/api/subscription.ts。M8-S06 模拟，WX-04 接入直发 |
| 标签分页、报损和 SOP 汇总 | 标签按业务可见记录裁剪，巡查计数复用读取条件。报损与高频各自按门店范围验权，授权外数据不能进入分母、分组或红点 | server/src/infra/prisma/prisma.service.ts、sop/frequency。当前没有通用全店报表导出接口 |

## 赋值取舍和实施校验

1. A 轨 `StoreAccessService.requireStore('A')` 与 `memos.service` 原来允许五类有效门店人员提交，含执行总监和有管辖的督导。作者转单限三类卡。交班可见和确认只保留原三类，所有人可在提交时指定合格接收人，指定并不开放交班卡。兼职与店员原能力相同，保留两个定义。管理类记事与报损统计分开。
2. 任务执行资格按原巡查候选和单条转派四类，复核资格由原可实际获得职责的路径反推。店长曾可在记事转单时自留复核，故保留整改和筹备复核，未凭通用验收函数放开兼职与店员的复核候选。督导可复核全部类型。执行总监原可接任复核、处理接手巡查和下一轮计划，但无执行资格。R4–R6 取代仅店长或首位督导作为记事默认人，统一同类型资格。转派和批量交接的限制分别保留。通过和打回共享同一复核权，分别校验提交状态、内容和写日志，不能由提交权推导。
3. `inspection.received.read` 仍须有巡查接任证明。编辑、剔除、确认都必须先满足对应巡查读取条件。角色重命名、获得编辑权限或曾经提交均不能替代接任证明。该限制与待办单条转派无关。
4. 依据不足的候选能力不进入种子：历史计划的备忘卡编辑与剔除未形成有效路由，执行总监全局看板、月度履职报表和外部系统写入在未来版本范围，不能凭此赋权。巡查直接产生的单店 SOP 可由总监接任复核职责，旧池的评审入口仅管辖督导具备，保留该差异，未给总监增加池可见权或导出权。处置见 F7。OQ-11 已确定后台直发，不设独立微信接收权限，业务资格不能代替用户同意。
5. 目录种子按每行编码、范围、适用端、用途与角色向量逐项快照比对。对每行构造同权限异名副本、同名无权角色、跨店及状态不符四种样本。对必需组合只去掉其中一项，断言拒绝或隐藏相应字段。HTTP 覆盖以 [OpenAPI](../contracts/openapi.yaml) 原 70 个操作逐项登记，再追加上述非 OpenAPI 路由及目标新增端点，核对所有 Controller、直接 Fastify 与 Worker 路径，禁止从前端按钮反推服务端授权。

### 微信接收资格（仅限版本 1 升级对照，WX-03 取消）

| 权限编码 | 权限名称 | 所属模块 | 适用端 | 数据范围要求 | 业务前置条件 | 产品管理员 | 兼职店员 | 店员 | 店长 | 督导 | 执行总监 | 对应接口 | 现有依据 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `wechat.dispatch.receive` | 食安红线派单 | 微信接收资格 | 小程序、服务端 | S/M | 实际执行人且非本人派单，任务仍待处理，已订阅 | — | — | — | ✓ | — | — | `FOOD_SAFETY_DISPATCH` | notifications/dispatch、delivery、C0.1.20 |
| `wechat.verify.receive` | 整改待验收 | 微信接收资格 | 小程序、服务端 | S | 实际复核人，最新提交非本人，待验收且已订阅 | — | — | — | — | ✓ | — | `VERIFY_PENDING` | notifications/verification-event、delivery、C0.1.20 |
| `wechat.overdue.receive` | 超期提醒 | 微信接收资格 | 小程序、服务端 | S/M | 已超期未闭环，本人执行或复核，已订阅 | — | — | — | ✓ | ✓ | — | `OVERDUE_ALERT` | notifications/daily、delivery、C0.1.20 |
