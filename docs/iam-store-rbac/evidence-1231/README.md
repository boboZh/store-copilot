# IAM × 青楚巡店联调实测 · 2026-12-31

[按编号看 148 张截图](index.html) · [只看需要本人验证的项目](../manual-pending.md) · [原用例](../manual-integration.md) · [查库结果](data.txt) · [接口摘录](requests.txt) · [自动化日志](checks.txt) · [模型调用](models.txt)

**主流程 28 条中，10 条在本轮隔离范围通过，15 条部分验证，2 条有差异，1 条受阻。** 00、T1、T2、U1 及微信 7 项另计。未完成同一身份从 IAM 登录巡店、移除、复邀、停订再恢复的连续验收。

## 优先处理

- **18 撤权后恢复不顺畅。** 周撤李明店员授权，林的确认请求返回 409 ROLE_CONTEXT_CHANGED。旧页仅显示「登录或权限已变更，请重新进入」，点「刷新记录」提示「记录或身份无效，请重新进入」。回工作台重进才能看到原巡查。后端没有错误派单，恢复授权后重新派单成功。建议检查旧详情页刷新和重选路径。[旧页](shots/18-blocked.jpg) · [刷新](shots/18-refresh.jpg) · [重进](shots/18-before-restore.jpg)
- **17b–d 真实模型未返回可用结果。** 否定、近似姓名、跨卡指派各跑两轮，每轮主备均超时。模型结果解析器只映射给定代号。额外注入错误的李明代号，否定句和近似姓名句均可被映射为李明，模拟正确输出无法证明语义正确。先排查响应时延，再用同一组文字及语音复测。[两轮调用记录](models.txt)
- **10 返甲后需要重选。** [操作单](../manual-integration.md)原期望保留杭州巡查，实测返甲弹出选择角色。按 [R3 第 5 条](../../store-rbac-requirements.md)切企会重建上下文，此处先记用例差异。重选后范围正常。[返甲页面](shots/10-mini-back.jpg)

## 环境与判断方法

- 当前 Codex 会话使用桌面电脑操作与项目自带浏览器测试，未发现可单独调用、可核实为 Skydive 的专用入口。00 的 Web 入口为本机实际 HTTPS 服务。IAM 使用临时 Spring Boot、浏览器与容器数据库，验证码、产品落地页用测试替身。02 空态和 05 名单是独立模拟页面。
- 巡店使用自建甲乙、林周陈李明四个合成身份、独立浏览器会话和隔离 PostgreSQL、Redis。管理前端及移动端页面操作经过 Nest 业务接口、授权检查及数据库。身份、成员目录、企业切换签发、图片存储用临时服务。移动端用 uni-app H5 副本替代设备，适配了底栏、选图、文件与设备接口。所有图片均为编号测试图。站内消息主动触发处理器，未启用微信真发。
- 12–16、18、22–25 的业务链路用文字和补卡接口准备数据。测试副本将解析置为失败后补卡，初始红线和标签是测试输入，未核验真实 AI 归类。17 另走项目文本模型路由和解析代码，用虚构名册与词典，未调用麦克风。网关、冷启动、微信投递和重放另跑自动化测试。
- 通过表示该行的功能断言成立，有实测截图，写入还通过重开、对方身份或数据库核查。部分表示有步骤未覆盖。差异保留实际表现，阻塞未判成功。页面截图不能单独证明唯一写入或跨系统登录。
- 主流程结束时 1 条记事、6 张任务。15:45 表单更新后再用周加做一张，确认新版「下一步」生效。最终 2 条记事、7 张任务，2 已完成、5 待处理，另有周负责的 2 条未确认巡查。编号前缀分别为冷柜 ca8df783、纸箱 3ded56ca、撤权 1655a28b、中间版 97ecc508。15:47 起交互再次调整，另开空库用 15:50 版本复跑，林用督导、陈用店长，直接确认版编号 b792a6d6。12 前两图、13 前三图对应当前版本，后续图片为早期流程。完整编号和主批次图片字节数见[数据库回读](data.txt)。

## 逐条结果

| 编号与用例 | 结果 | 观察与边界 | 截图按顺序打开 |
|---|---|---|---|
| 00 本机入口 | 部分 | 本机 IAM 两个管理入口均可见，巡店跳到统一登录，未发短信。企业列表与取消用移动端副本核对，未更动正在使用的微信开发者工具。 | [1](shots/00-iam.jpg) [2](shots/00-store.jpg) [3](shots/00-login.jpg) [4](shots/00-list.jpg) [5](shots/00-cancel.jpg) |
| 01 建租与冲突 | 部分 | IAM 浏览器创建 journey，另一标签提交同码被拒，列表只有一个同码租户。未截取一次性凭证，未验证编辑时编码只读。 | [1](shots/01-tenant.png) [2](shots/01-conflict.png) |
| 02 首次改密 | 部分 | 甲管用一次性密码改密并重登。未开通的产品空态来自另一组页面模拟数据。巡店登录页明确限制专用账号。 | [1](shots/02-login.png) [2](shots/02-empty.png) [3](shots/00-store.jpg) |
| 03 开通与邀请 | 部分 | 隔离 IAM 完成测试产品开通及邀请记录检查。开通、邀请使用各自测试数据，未向四个真人手机号分发。 | [1](shots/03-enabled.png) [2](shots/03-invite.png) |
| 04 接受邀请 | 部分 | IAM 浏览器验证加入、成员显示与过期提示，另有 28 项邀请接口测试。未将四份邀请连续兑换为本轮巡店身份。 | [1](shots/04-joined.png) [2](shots/04-member.png) [3](shots/04-expired.png) |
| 05 管理员与个人账号 | 部分 | IAM 设密页、管理员名单模拟页及产品管理员接口测试通过。巡店另建两位管理员，未连通真实短信及密码回调。 | [1](shots/05-password.png) [2](shots/05-admin.png) [3](shots/22-before.jpg) [4](shots/22-balance.jpg) |
| 06 两区两店 | 通过 | 从空白甲创建杭州 A 店 HZA01、宁波 B 店 NBB01。重载后共两店，区域、店码、启用及常规运营期正确，无乙店码。 | [1](shots/06-shops.jpg) [2](shots/11-unchanged.jpg) |
| 07 角色与范围 | 通过 | 复制督导为杭州巡查，增加门店读取后权限 41→42。另建三权限宁波查看。四人共六项授权，重新读取时门店相符。切角后分别只见 A 或 B。 | [1](shots/07-tree.jpg) [2](shots/07-saved.jpg) [3](shots/07-roles.jpg) [4](shots/07-grants.jpg) [5](shots/11-A.jpg) [6](shots/11-B.jpg) |
| 08 门店默认人 | 通过 | A 店保存后重开仍为陈执行、林复核。待办表单的复核候选排除李明。无资格候选的拒绝另由 defaults 数据库测试核对。 | [1](shots/08-defaults.jpg) [2](shots/12-form.jpg) [3](shots/12-preview.jpg) |
| 09 移动端身份 | 部分 | 测试登录下林切宁波仅见 B、无巡查入口，切杭州见 A 且能巡查。陈、周、李明分别用店长、督导、店员进入。微信首次授权与免重绑未验。 | [1](shots/09-B.jpg) [2](shots/09-A.jpg) [3](shots/09-chen.jpg) [4](shots/09-zhou.jpg) [5](shots/09-li.jpg) |
| 10 切换企业 | 差异 | 双端取消未换企，进入乙后只见 YIA01。移动端返甲要重选杭州巡查，重选后只见 HZA01。乙以独立店码和区域核对，未准备乙专用业务记录。 | [1](shots/10-warning.jpg) [2](shots/10-cancel.jpg) [3](shots/10-yi.jpg) [4](shots/10-return.jpg) [5](shots/10-mini-cancel.jpg) [6](shots/10-mini-yi.jpg) [7](shots/10-mini-back.jpg) [8](shots/10-mini-resume.jpg) |
| 11 双标签失效 | 通过 | 后台切杭州巡查时另一页的编辑框自动关闭，无旧写请求。恢复管理身份后仍是 A 店。移动端会话独立可用。服务端版本冲突另有 session 测试。 | [1](shots/11-draft.jpg) [2](shots/11-reset.jpg) [3](shots/11-A.jpg) [4](shots/11-B.jpg) [5](shots/11-unchanged.jpg) [6](shots/09-A.jpg) |
| 12 记事取消 | 部分 | 当前直接确认版重测，表单选中原图、陈执行、林复核，取消后陈零单。以下为早期版本。文字及测试图补传成功，手动设备卡预选陈、林，未来期限及现场图正确。返回修改并取消，陈仍零单。中间版另验标题、改人、图片勾选、另传及移除，下一步后取消李明未收到新单。语音和自动拆卡未覆盖。 | [1](shots/12-current.jpg) [2](shots/12-current-none.jpg) [3](shots/12-input.jpg) [4](shots/20-list.jpg) [5](shots/12-form.jpg) [6](shots/12-preview.jpg) [7](shots/12-cancel.jpg) [8](shots/12-none.jpg) [9](shots/12-new-picker.jpg) [10](shots/12-new-photo.jpg) [11](shots/12-new-form.jpg) [12](shots/12-new-preview.jpg) [13](shots/12-new-none.jpg) |
| 13 记事确认建单 | 通过 | 当前版点击一次确认创建，林与陈均打开 b792a6d6，独立空库只有一张单。此前重开同一卡再确认，陈仅一张。卡片改为查看待办，双方打开的编号均为 ca8df783。中间版独立复测编号 97ecc508，陈收到一份。 | [1](shots/13-current-one.jpg) [2](shots/13-current-detail.jpg) [3](shots/13-current-link.jpg) [4](shots/13-linked.jpg) [5](shots/13-card.jpg) [6](shots/13-one.jpg) [7](shots/13-task.jpg) [8](shots/13-new-preview.jpg) [9](shots/13-new-card.jpg) [10](shots/13-new-one.jpg) [11](shots/13-new-detail.jpg) |
| 14 巡查改人派单 | 部分 | 用图文补卡。将纸箱改为一般问题和卫生标签，关联现场图，改李明后保存刷新仍在。改周复核，预览未发单，确认后李明一张、陈无此单。未验真实语音生成类型。 | [1](shots/14-default.jpg) [2](shots/14-saved.jpg) [3](shots/14-preview.jpg) [4](shots/14-none.jpg) [5](shots/14-one.jpg) [6](shots/14-chen.jpg) |
| 15 缺图、提交与打回 | 通过 | 只有说明时提交按钮禁用。加图后进入待验收，周打回，李明可见请补通道全景并可重做。 | [1](shots/15-text.jpg) [2](shots/15-pending.jpg) [3](shots/15-reject.jpg) [4](shots/15-redo.jpg) |
| 16 第二轮验收 | 通过 | 第二图与前图不同，林无验收按钮。周填写通道畅通后同单已完成，原图、两轮提交、打回及通过均保留。 | [1](shots/16-resubmit.jpg) [2](shots/16-no-review.jpg) [3](shots/16-final.jpg) |
| 17 文本识人及分卡 | 阻塞 | 17a 真实模型在 6842 ms 提取李明。17b 否定、17c 李明华、17d 两事项在主备各 10 秒预算下两轮全部超时。未验证实际语音和界面预选。图为调用日志。 | [1](shots/17-model-log.jpg) |
| 18 确认前撤权 | 差异 | 只撤李明 A 店授权，旧确认返回 409，原页提示重新进入，点刷新仍无效。退出重进可见未确认原卡，无静默派单。恢复 A 店并重选后仅派出一张。 | [1](shots/18-preview.jpg) [2](shots/18-withdrawn.jpg) [3](shots/18-blocked.jpg) [4](shots/18-refresh.jpg) [5](shots/18-before-restore.jpg) [6](shots/18-restored.jpg) [7](shots/18-recheck.jpg) [8](shots/18-committed.jpg) [9](shots/18-received.jpg) |
| 19 上传中断排队 | 部分 | 模拟图片连接中断，A 店有 1 条待同步。未实测录音中断网、离线新录音和真机存储。设备离线逻辑有独立脚本覆盖。 | [1](shots/19-one.jpg) [2](shots/12-input.jpg) |
| 20 跨角色补传 | 部分 | 同一条冷柜记事切 B 后显示 0 并提示原授权，恢复传图并切回 A 重试，归零且服务端只有一条原记事，无自动派单。未在手机重启后复核。 | [1](shots/20-B.jpg) [2](shots/20-after.jpg) [3](shots/20-list.jpg) [4](shots/12-none.jpg) [5](shots/12-form.jpg) |
| 21 站内工作提醒 | 通过 | 周收到整改待验收，李明收到整改已打回。B 店未读 0 且列表空。切回 A 重复打开两次都进 3ded56ca，未读由 1 到 0。使用站内处理器，微信未真发。 | [1](shots/21-zhou.jpg) [2](shots/21-pending.jpg) [3](shots/21-unread.jpg) [4](shots/21-B.jpg) [5](shots/21-empty.jpg) [6](shots/21-return.jpg) [7](shots/21-zero.jpg) [8](shots/15-redo.jpg) |
| 22 撤管理员 | 部分 | 移除林的模拟管理员标记后后台仅余两项业务角色，冷柜仍由林复核。周可管理并接任。未通过同一 IAM 名单实时撤权，待交接巡查提前建好。 | [1](shots/22-before.jpg) [2](shots/22-lost.jpg) [3](shots/22-still.jpg) [4](shots/22-open.jpg) [5](shots/22-balance.jpg) |
| 23 开始离职 | 通过 | 周核对林的旧任职并开始办理。4 项复核、1 项待确认、默认复核阻止完成。发起转派时林从接收人列表消失，违规写入另有数据库断言。 | [1](shots/23-block.jpg) [2](shots/23-no-lin.jpg) |
| 24 分批交接与办结 | 部分 | 四项复核及一份巡查分批交周，余量清零仍被默认职责拦截。默认复核改周后可办结。林双端无业务权限，模拟企业成员关系仍在。真实 IAM 同步待联验。 | [1](shots/24-review.jpg) [2](shots/24-inspection.jpg) [3](shots/24-received.jpg) [4](shots/24-inherited.jpg) [5](shots/24-default-block.jpg) [6](shots/24-cleared.jpg) [7](shots/24-closed.jpg) [8](shots/24-denied.jpg) [9](shots/24-mobile.jpg) [10](shots/24-member.jpg) |
| 25 接任后办原单 | 通过 | 陈在原冷柜单附维修图，周按原编号验收。日志记录林转周。新建另一份巡查，预览预选陈和周，取消未派单。 | [1](shots/25-repair.jpg) [2](shots/25-done.jpg) [3](shots/25-defaults.jpg) [4](shots/24-mobile.jpg) |
| 26 取消与确认移除 | 部分 | IAM 独立浏览器验证移除警告、取消、确认与历史。巡店用另一个隔离会话复查乙店仍在。没有用巡店拒绝推断 IAM 会话吊销。 | [1](shots/26-warning.png) [2](shots/26-cancel.png) [3](shots/26-removed.png) [4](shots/26-before.jpg) [5](shots/26-after.jpg) |
| 27 同号新任职 | 部分 | 模拟相同账号换新任职。旧角色为空且组织页拒绝，仅新授杭州巡查后只见 A 店，原任务没有回流。未走真实重新邀请链路。 | [1](shots/27-new.jpg) [2](shots/27-none.jpg) [3](shots/27-denied.jpg) [4](shots/27-empty.jpg) [5](shots/27-grant.jpg) [6](shots/27-only.jpg) [7](shots/27-A.jpg) [8](shots/27-todo.jpg) |
| 28 订阅停用与恢复 | 部分 | IAM 专测产品先验证限期改永久，再以永久为基线停用和恢复，数据库确认仍为原起始时间、永久、有效，第 5 版。未对同一巡店双端做停订及重登验证。 | [1](shots/28-on.png) [2](shots/28-disabled.png) [3](shots/28-restored.png) |
| T1 单条转派 | 部分 | 第一单周复核，陈转李明后周仍可见。第二单周转陈后自动退出详情，周列表无此单，陈一份。候选排除当前执行人。用无期限测试单，未验真机系统返回。 | [1](shots/T1-candidates.jpg) [2](shots/T1-review.jpg) [3](shots/T1-li.jpg) [4](shots/T1-exclude.jpg) [5](shots/T1-exit.jpg) [6](shots/T1-chen.jpg) |
| T2 丢失回执 | 部分 | 在写入成功后断开响应，出现遮罩和结果待核对提示。周重读返回 403。林查到一次周转陈，陈只收一份。未实测真机连点及返回手势。 | [1](shots/T2-lock.jpg) [2](shots/T2-unknown.jpg) [3](shots/T2-result.jpg) [4](shots/T2-chen.jpg) [5](shots/T2-left.jpg) |
| U1 布局与操作 | 部分 | 390 像素后台可打开、取消切企，仍在乙。移动端副本按企业、门店、角色排列，行动计划刷新仍保留。长名、双店切换、大字和真机触控未签收。 | [1](shots/U1-warn.jpg) [2](shots/U1-same.jpg) [3](shots/U1-mine.jpg) [4](shots/U1-filter.jpg) |
## 微信专项与工程复测

W0a、W0b、W0c、W1、W2、W3、W4 均未真发，均不计通过。以下是脚本覆盖边界，未提供手机实收截图。

| 编号 | 本次脚本覆盖 | 仍缺 |
|---|---|---|
| W0a、W0b | 申请条件、逐项回执、拒绝不阻断、记住选择再申请、离线不弹 | 原生授权弹窗、记住选择和微信设置生效 |
| W0c | 回执去重与并发、投递占用和重放保护 | 同意两次后两项实际到达 |
| W1 | 红线事件优先、发送前核权和模拟投递 | 76601 即时到达和点击 |
| W2、W3 | 北京时间窗口、最新提交及职责复核、去重 | 79895、79943 晨间到达及详情 |
| W4 | 拒绝后站内链路、已读、跨角色隔离和权限复验 | 微信旧消息在切企及交接后的点击 |

## 运行与复测记录

- [测试结果摘录](checks.txt)包含 IAM 5 项架构测试、114 项集成测试（含 6 项浏览器场景）、5 组模拟页面检查，巡店 20 组 244 项数据库测试、75 项后台前端、最终 269 项移动端、94 项网关及输出等测试。94 项含 4 项临时模型映射断言。重复运行的版本不累加。没有将编译、映射断言或单元测试折算成手工单通过数。
- 首次附加测试因本机回环监听受限，42 项失败。开放本轮测试监听后重跑 94/94。IAM 订阅追加停用和恢复后，原测试仍断言版本 3，实际 5。按 5 次成功写入调整临时测试并重跑，数据库同时核对有效状态、开始时间与永久期限。
- 临时 H5 底栏覆盖选项、图片服务回传不完整、存储注册时序和切企关闭旧会话时身份错配都发生在测试适配层。补齐后重跑，原队列和原会话均恢复。接口记录中 close-context 的 409 属于此项，与第 18 条业务确认返回 409 分开。首次进入直接创建表单时一次在详情加载期间未打开，重开后取消和确认均完成。
- 工程待补包括 01 编辑编码只读、02–05 和 22–28 同一 IAM 租户全程回调与双端失效、10 乙专用业务记录、18 刷新恢复、17b–d 模型超时、真实对象存储、通知服务常驻投递、T1 有期限转派以及 U1 长名与同角色多店。当前无可复用的四人真实微信身份。12、13 最新表单单独验证过，不把此前录制的旧预览步骤当成当前验收路径。
- 两批测试容器及本轮临时服务均已关闭，原本机开发环境保留。没有改动日常企业数据，隔离身份和单号不能在日常环境复用。真机与本人体验另见[人工清单](../manual-pending.md)。
