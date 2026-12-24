# 接入差异与设计验收

[设计系统首页](README.md) · [基础变量](foundations.md) · [页面模式](pages.md)

本页记录 2026-12-23 的仓库样式与青楚 2.0.0 的差异。下方检查项供后续设计评审和实际接入使用，尚未执行应用改造或实机验收。

<a id="web"></a>
## Web 现状与目标

| 现有位置 | 观察 | 后续核对 |
| --- | --- | --- |
| [样式入口](../../admin-web/src/main.ts)、[全局样式](../../admin-web/src/styles/index.scss)、[变量](../../admin-web/src/styles/variables.scss) | Element Plus 后加载项目样式。主题和链接 #567ced，正文 14px，背景 #f4f5fb，图片默认 cover | 对照 action、body、canvas。区分 16px 正文和 14px 表格。标识需完整显示，核查固定宽高下是否裁切 |
| [Element Plus 覆盖](../../admin-web/src/styles/element.scss) | :root 和树、复选框、表格、标签各有硬编码值。树行高 36px | 04 的 element-plus.css 在库样式之后使用，核对最终生效值。树选中看 selected，表格分隔看 line，输入界线看 border。保留紧凑与常规两类密度，树行高单独评审 |
| [页面容器](../../admin-web/src/components/custom-page/index.vue)、[管理页样式](../../admin-web/src/pages/org/management.scss) | 页面左右内边距 16px，标题 24/32px，左栏默认 224px。管理容器最小宽 920px，白底、10px 圆角 | 检查外壳与容器总边距、28/38px 标题、16px 面板圆角。重点检查窄屏下侧栏加最小宽度是否裁掉操作列 |
| [通用弹窗](../../admin-web/src/components/custom-dialog/index.vue) | 默认宽 480px，加载中限制取消、关闭与 Esc。已有自定义页脚 | 检查长文案、键盘焦点、提交失败后能否恢复交互。弹窗、下拉菜单、通知可能挂载到页面外，应核查实际祖先 |

04 的 Web 顺序为 tokens.css、components.css，根容器 .qc-ui。本期主题使用 light，Element Plus 映射在 .qc-el 下。核查弹层祖先能否同时读到语义变量和组件覆盖。适配文件将 Element Plus 的 info 映射到 neutral，业务“处理中”如需 info 应按具体语义核对。局部试用时注意 tokens.css 还声明了 :root。

<a id="miniapp"></a>
## 小程序现状与目标

依据 [uni.scss](../../miniapp/src/uni.scss)、[App.vue](../../miniapp/src/App.vue)、[pages.json](../../miniapp/src/pages.json) 与 04 的 miniapp/qingchu.scss。下表为候选映射，逐用途确认。

| 当前变量或配置 | 建议对应 | 注意事项 |
| --- | --- | --- |
| `$sc-primary`、`$sc-primary-soft` | action、selected | 主色现为 #2563eb。装饰底色与选中背景分开判断 |
| `$sc-danger`、`$sc-danger-soft`、`$sc-warning`、`$sc-success` | danger、danger-bg、warning、success | 同时核对各自背景，食安、打回与超期保留文字 |
| `$sc-text-primary`、`$sc-text-secondary`、`$sc-text-muted` | ink、muted、soft | 当前全局正文 28rpx，接入示例 32rpx / 48rpx，先看真实换行和大字体 |
| `$sc-bg-page`、`$sc-bg-card`、`$sc-border-color` | canvas、surface、line 或 border | 装饰分隔与输入边界不可一对一替换 |
| `$sc-radius-sm`、`$sc-radius-md`、`$sc-radius-lg` | 小标签、控件、面板 | 当前 12/20/28rpx。按实际设备核对，避免直接替成同数值 px |
| pages.json 的 globalStyle、tabBar | 页面、导航、选中与常规前景 | 配置中独立写入背景与选中色，不能依赖页面 SCSS 自动覆盖。底部顺序核对“工作台、待办、我的” |

uni-app 查 SCSS，原生小程序查 WXSS。04 样式在 page 或 .qc-page 提供变量，本期不启用 .qc-night。验证样式作用域、设备对 CSS 变量的支持和原生导航区域。使用图标时对照 [icons.csv](../brand-inventory/icons.csv) 的常规、选中与反白文件。

## 可复用验收清单

建议先用 W03 验证树、表格和弹层，用 M09 验证状态叠加与窄屏。此选择仅用于覆盖典型差异。每项按实际页面记录通过、未通过、未测或不适用，并附截图或复现条件。

- [ ] **范围**　核对页面编号、角色、企业或门店上下文。样稿中的销售、地图、交易和营销元素没有被带入无关页面。
- [ ] **标识与字形**　字标等比、净空合规，缺少首选字体时中英文和数字仍可读。图标来源、状态文件和分发声明可追溯。
- [ ] **颜色**　核对实际渲染前景与背景。手册 p.8 和 09 内部目标为正文 ≥ 4.5∶1、控件边界与焦点 ≥ 3∶1。浅色 soft / canvas 仅 4.508∶1，改变透明度后重测。本期仅验收浅色，系统偏好改为深色时页面仍应保持浅色。
- [ ] **Web**　在 1280 × 800、1024px 宽及更窄窗口检查工具栏、长名称、表格滚动、弹层、Tab 顺序、焦点可见与关闭恢复，检查禁用、悬停、按下和减少动画。
- [ ] **小程序**　在 320、360、390px 宽及平板横竖屏检查触控区、大字体、图片、软键盘、底部安全区和末项可达。检查原生 Tab 与页面颜色。
- [ ] **状态**　分别审查首次加载、刷新、真实空态、筛选为空、字段错误、权限不足、请求失败和提交中。检查禁用原因与错误恢复提示。
- [ ] **任务与弱网**　对有相关需求的页面检查超期叠加打回、录音中断恢复、离线暂存、同步结果和待确认。未经确认的操作不展示成功。
- [ ] **接入验证**　按实际改动执行对应端构建与页面测试。04 的 smoke-test.mjs 仅覆盖独立包的金额、指定配色、组件变量引用及图标键数量，不能代替页面验收。

| 页面 / 版本 | 角色与场景 | 设备、宽度、主题 | 核对项与预期 | 实测及证据 | 结论与待处理项 |
| --- | --- | --- | --- | --- | --- |
| 待填 | 待填 | 待填 | 待填 | 待填 | 未测 |
