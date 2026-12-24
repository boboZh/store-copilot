# 基础变量与品牌资产

[设计系统首页](README.md) · [组件与交互](components.md) · [验收清单](acceptance.md)

## 语义色

来源为手册 p.7–8、04 的 tokens.json、tokens.css 和 miniapp/qingchu.scss。下表每行是两端共有的 CSS 变量。使用时按用途取值，同一色值可能承担不同角色。本期只取浅色主题。主按钮使用 action 底色和 on-action 白字。浅色页面可局部使用深色图形或文字。

| 变量 | 浅色 | 用途 |
| --- | --- | --- |
| `--qc-canvas` | #F2F6F5 | 页面底色 |
| `--qc-surface` | #FFFFFF | 面板与列表底色 |
| `--qc-subtle` | #F5F8F7 | 次级区域 |
| `--qc-ink` | #142E2B | 正文与标题 |
| `--qc-muted` | #526B67 | 次要信息 |
| `--qc-soft` | #607570 | 辅助说明与占位 |
| `--qc-line` | #D6E2DF | 装饰分隔线 |
| `--qc-border` | #7A928D | 可识别的输入边界 |
| `--qc-action` | #006E61 | 主操作底色 |
| `--qc-hover` | #00594F | 主操作悬停 |
| `--qc-pressed` | #064A43 | 主操作按下 |
| `--qc-on-action` | #FFFFFF | 主操作文字和图标 |
| `--qc-selected` | #D5F6F0 | 选中背景 |
| `--qc-focus` | #00796C | 键盘焦点 |
| `--qc-disabled` | #E5EBE9 | 禁用背景 |
| `--qc-disabled-ink` | #5C6D68 | 禁用文字 |
| `--qc-success` | #16713F | 成功前景 |
| `--qc-success-bg` | #E4F6E9 | 成功背景 |
| `--qc-warning` | #8A4A06 | 提醒前景 |
| `--qc-warning-bg` | #FFF2D8 | 提醒背景 |
| `--qc-danger` | #B12C36 | 失败与高风险前景 |
| `--qc-danger-bg` | #FFECEE | 失败与高风险背景 |
| `--qc-info` | #205DA4 | 进度与信息前景 |
| `--qc-info-bg` | #E7F1FF | 进度与信息背景 |
| `--qc-neutral` | #526562 | 普通状态前景 |
| `--qc-neutral-bg` | #E9EFED | 普通状态背景 |

将 action、hover、pressed 分别与 on-action 配对。五类状态前景使用同名 -bg。line 只用于分隔，输入框轮廓用 border。09 仅检查指定底色，叠加图片、透明遮罩或更换背景后重新核对对比度。

## 文字与数值

手册 p.9、04 的 tokens.json → type。下表为 Web 的字号 / 行高，单位 px。中文依次用 PingFang SC、Microsoft YaHei、Noto Sans CJK SC、sans-serif。数字优先 Arial，表格并列数值右对齐、等宽数字。未随资源库提供字体文件。

| Web 变量 | 字号 / 行高 | 字重 | 适用内容 |
| --- | --- | ---: | --- |
| `--qc-type-title` | 28 / 38 | 600 | 页面标题 |
| `--qc-type-section` | 20 / 28 | 600 | 分区标题 |
| `--qc-type-body` | 16 / 24 | 400 | 正文、常规表单 |
| `--qc-type-table` | 14 / 22 | 400 | 表格与明细 |
| `--qc-type-caption` | 12 / 18 | 500 | 辅助说明，关键错误保留正文可读性 |
| `--qc-type-amount` | 40 / 48 | 700 | 金额专用 |
| `--qc-type-total` | 56 / 64 | 700 | 顾客屏金额专用 |

项目建议：W02 的统计数字按内容和空间选用标题层级，保留单位。数据尚未返回时展示加载反馈，缺失用“—”，确认为零才显示 0。门店编号保留原始文本。避免将收银专用的大字号直接套到统计卡。

## 间距、尺寸与反馈

依据手册 p.10、04 的 tokens.css、components.css、README.md §3–4。下列后缀按列举顺序对应数值。

| Web 变量族 | 值 | 用法 |
| --- | --- | --- |
| `--qc-space-*` | 0、4、8、12、16、20、24、32、40、48、64 px | 后缀为数值。项目建议图文间 4–8、表单项间 12–16、分区间 16–24。面板示例内边距 20 |
| `--qc-radius-*` | small 6、control 10、panel 16、display 24、pill 999 px | 小标签、控件、面板、展示区及胶囊形 |
| `--qc-height-*` | compact 32、control 40、touch 48、pos 56 px | 紧凑、常规、移动触控、收银。内容换行时允许增高 |
| `--qc-motion-*` | fast 120、standard 180 ms | 按下反馈与普通过渡。减少动效时取消非必要动画，保留文字进度 |

**小程序单位**：04 的 miniapp/qingchu.scss 示例正文 32rpx / 48rpx，单元格上下 24rpx、左右 32rpx，提交按钮圆角 20rpx，单元格和提交按钮最小高度 48px。rpx 随宽度变化，触控下限单独用 px 核对。手册的 16 px 页面边距作为视觉参考，勿将 32rpx 与 16px 视为所有机型下恒等。小程序文件仅提供语义色和部分样式，不直接引用 Web 独有的尺寸变量。

<a id="brand"></a>
## 标识、图标与 IP

- **字标**。手册 p.3–6、01。白色透明母版副本为 `01-品牌标识/wordmark-white.png`，浅底示例为 `01-品牌标识/wordmark-pine.svg`。按原比例完整显示，四边净空至少为实际字高的 1/4，横向完整字标建议宽 ≥ 48px。禁止字体重打、拉伸或拆色。停用旧 Q 主标。
- **应用入口**。02 的母品牌方图在 16–48px 用简记，64px 起显示全字。首次出现配全名。浏览器页签可查 `02-产品与应用图标/favicon.svg`。简记不作复选框或成功图标。原标青 #65D8D1、深松绿 #103D37 属于品牌色，产品入口色仅用于相应产品入口或引导区。
- **功能图标**。手册 p.11、03。[按用途选图](../brand-inventory/icons.png)后从[逐键索引](../brand-inventory/icons.csv)取原件。网格 24 × 24，描边 1.8，圆端圆角。默认 24px，表格 16–20px，移动触控容器 ≥ 48px。Web 内联 SVG 使用 currentColor，外部 img 无法继承。小程序按 normal、selected、inverse 选择 72px 原图。随分发保留 LICENSE-Lucide.txt。
- **角色**。手册 p.14–15、08-小青IP/小青IP形象规范.pdf p.10–11。如已选用引导插图，从[原图索引](../brand-inventory/ip.png)取对应方向，不镜像，建议同屏一个。错误、权限和复核场景先说清原因及可执行操作。06 的设备图和 07 的海报、横幅不进入业务组件规范。
