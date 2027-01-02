# Store Copilot 管理端精简壳子

保留 Vue 3、TypeScript、Vite、Vue Router、Pinia、Element Plus、Axios 和 Sass。
沿用原蓝色主题、顶部栏和侧边菜单。已接入 BFF 单点登录、租户切换与权限控制。

## 启动与检查

使用 Node.js 22.18 或以上版本；测试使用 Node 原生 TypeScript 支持，无需额外测试框架。
目录内的 `.nvmrc` 选择 Node.js 22；使用 nvm 时先执行 `nvm install`、`nvm use`。

```sh
npm ci
cp .env.example .env.local
npm run dev
```

默认地址：`http://localhost:2001`。

```sh
npm run typecheck
npm run lint
npm run format:check
npm test
npm run build
npm run preview
```

`test` 覆盖权限匹配、分页参数和查询响应乱序；`build` 单独负责编译产物。
依赖基线已更新，具体安装版本由 `package-lock.json` 固定；复制项目后使用 `npm ci` 复现构建。
锁文件使用公共 npm 下载地址，不依赖原公司的 npm 服务。

## 依赖基线与升级说明

2026-12-11 从 npm 官方仓库核对稳定版后升级：

| 依赖 | 基线版本 |
| --- | --- |
| Vue / Vue Router / Pinia | 3.5.47 / 5.7.0 / 4.1.0 |
| Element Plus / 图标 | 2.14.9 / 2.3.2 |
| Axios | 1.22.0 |
| Vite / Vue 插件 | 8.4.2 / 6.1.1 |
| TypeScript / vue-tsc | 6.0.3 / 3.4.1 |
| ESLint / Vue 规则 | 10.16.0 / 10.13.0 |
| Sass / 组件自动引入 | 1.109.0 / 32.1.0 |
| Prettier | 3.10.2 |

TypeScript 使用 `~6.0.3`：当前 TypeScript ESLint 工具链支持范围为 `<6.1.0`，因此不跟随 TypeScript 7。
Node 类型声明保持 22 系列，与 `.nvmrc` 对齐，不使用更高 Node 主版本的 API 类型。

- `eslint.config.js` 使用 flat config，集中组合 JavaScript、Vue、TypeScript 规则和忽略目录；替代旧 `.eslintrc.cjs`、`.eslintignore`。
- TypeScript 使用 `Bundler` 模块解析，按 Vite 的方式识别包导出和路径别名；保留严格类型检查。
- Axios 1 的请求头通过 `config.headers.set()` 设置，沿用原生响应和错误处理约定。
- Sass 使用 `@use` 加载样式与变量；CSS 自定义属性中的 Sass 变量通过 `#{...}` 输出实际颜色。

维护时先核对 peerDependencies 再更新 lockfile，运行上面的全部检查；不要通过 `--force` 或 `--legacy-peer-deps` 绕过兼容性检查。

## 配置

| 变量 | 职责 | 默认值 |
| --- | --- | --- |
| `VITE_APP_TITLE` | 顶部标题及浏览器标题 | `Store Copilot` |
| `VITE_BASE_PATH` | 静态资源与路由部署前缀 | `/` |
| `VITE_API_BASE_URL` | Axios 请求前缀 | `/api` |
| `API_PROXY_TARGET` | Vite 开发代理目标，不提供给浏览器 | `http://127.0.0.1:3000` |

默认启用开发代理，代理保留 `/api` 前缀。
生产环境通过 Nginx 或其他服务配置反向代理；`mainpage.conf` 提供根路径部署和 history 路由回退。
部署到子路径时，还需同步调整服务器路径映射。
`VITE_` 变量会进入浏览器，不要填写密钥；`.env.local` 已忽略。

## 目录与边界

- `src/pages`：页面及 `*.route.ts`，路由自动收集。
- `src/layout`：原主题布局及递归菜单，支持多级导航。
- `src/components`：只保留 `CustomPage`、`CustomDialog`、`CustomAuth`，目录统一使用 `custom-` 前缀。
  Vite 自动扫描该目录注册组件，可使用 `<CustomPage>` 或 `<custom-page>` 等标签，无需在入口手动注册。
- `src/hooks/useTable.ts`：分页查询状态，脱离 UI 组件和具体接口响应结构。
- `src/utils`：请求、菜单构建、权限判断、下载和基础表单规则。
- `src/store/user.module.ts`：菜单折叠与内存中的权限集合。
- `src/styles`：变量、基础样式、Element Plus 主题覆盖。

新业务直接使用 `el-form`、`el-table`、`el-pagination`、`el-tree` 等组件。
Element Plus 组件保留自动引入，Vue 函数与图标显式导入，便于追踪依赖。
没有保留配置式表单、表格配置引擎或另一个组件插件体系。

## 关键代码说明

### 页面与菜单

参照 `src/pages/home/index.route.ts` 添加路由模块。顶层路由可使用 `src/layout/index.vue` 作为布局。
`meta.title` 决定菜单文本；没有标题的路由只是布局容器，其子项直接进入当前菜单层级。
`meta.hidden` 隐藏整个菜单分支，详情页可用 `meta.activeMenu` 指向所属列表。
`meta.keepAlive` 控制页面缓存；`meta.padding` 控制内容区留白。
菜单和路由访问校验共用权限判断，子路由还需要满足父路由的权限。

### 权限与认证

`CustomAuth` 只负责显隐；`permission` 可传单个权限或数组，数组要求全部满足。
除 /login 外，路由守卫每次导航先请求 `GET /api/v1/bff/session`，再按父子路由的 `meta.permission` 校验。首页和返回首页按钮暂用 `home:view`，具体权限码待业务侧确认。无权限跳转 /403，仍可切换租户或退出。业务 API 需独立校验权限。

按[管理端身份同步契约](../docs/contracts/README.md#管理端身份同步)共享登录身份。企业、账号或角色切换成功后同步失效旧页面。页面筛选和编辑他人的授权不广播。身份变化会丢弃未提交表单。GET session 返回的 X-CSRF-Token 仅在内存保存，Cookie 写请求自动携带。退出收到成功响应后清空页面身份并通知其他标签页，确认撤销后仅发起页顶层跳转至 `${IAM_ISSUER}/logout`。Portal 自行获取 CSRF 令牌，用户确认后清除当前 SSO 并停留在完成页。撤销未确认或地址不可用时仅提示本站已退出。断网或响应未确认时保留页面，允许重试和刷新恢复。业务端不向 Portal 转发本站令牌，也不依赖退出回跳。

### 请求

`utils/request.ts` 使用同源 Cookie，401 回到登录页。从 IAM 返回的可用企业中选择目标，成功后整页重载以清除旧缓存。当前登录回跳按根路径部署。开发时使用 localhost，保持与 [服务端 BFF 配置](../server/README.md#管理端单点登录) 一致。生产需在同源 HTTPS 网关转发 /api，禁止缓存鉴权响应及记录回调查询串。

### 分页查询

`useTable(fetchPage)` 要求 API 函数返回 `{ list, total }`，后端字段在 API 函数内转换。
例如 Spring Boot 接口返回 `records` 时，转换成 `list` 后再交给 hook，避免所有页面绑定一种后端结构。

- `handleQuery(params)` 保存条件并从第一页查询。
- `handleRefresh()` 使用当前条件、页码重新查询。
- `handlePageChange(page)`、`handleSizeChange(size)` 直接绑定分页事件，切换每页条数会回到第一页。
- `tableData`、`total`、`pageNo`、`pageSize`、`loading`、`error` 均为响应式状态。

hook 不自动请求。页面挂载时主动调用 `handleQuery()`，明确控制加载时机。
每次查询递增请求序号，旧请求的成功、失败和 finally 都不能覆盖新请求的状态。
失败保存在 `error`，不会从 hook 再次抛出；Axios 负责通用错误提示。

### 页面容器与弹窗

`CustomPage` 仅统一标题、工具栏和内容布局，具体表单与表格通过插槽编写。
`CustomDialog` 统一样式和确认按钮，额外属性转交 `el-dialog`。
点击确定只触发 `ok`，业务保存成功后由调用方关闭弹窗；取消按钮更新 `v-model` 并触发一次 `cancel`。
`close` 对应所有关闭方式，不与取消事件混用。
主题 CSS 只从入口加载一次，SCSS 自动注入仅包含变量与 mixin。

## 已移除

- 旧业务 API、全局风险/组织/地图状态及登录、修改密码页面。
- 配置式表单、搜索和表单弹窗；多套表格、分页、Tabs、树和重复基础控件。
- 隐患上报/详情、配送组件、地图、图表、Office 预览、上传和 UEditor。
- Pug、UnoCSS、IE 兼容构建、进度插件、重复样式加载、Node 内置模块模拟及相关依赖。
- 无关业务图片、图标字体、字体资源和静态示例。

地图、富文本、图表和文件预览等能力在业务需要时单独加入，不作为默认壳子依赖。

### V2 隔离联调

在仓库原有目录结构中运行 `VITE_PLATFORM_V2=true npm run build`。两端共用 [V2 解析器](../shared/platform-v2.ts)。将 `VITE_API_BASE_URL` 指向隔离网关的同源 `/api`，对应 BFF 回调为 `/api/v2/bff/callback`。本站本人接口与 BFF 读取 V2 原始响应，其他未变更的巡店业务路径沿用原业务契约，网关只能连接隔离服务。禁止把未注册路由转发到旧环境。对照构建不启用此选项。

工作台先选角色，再按用途选择分支、门店或接口允许的全部获准范围。门店默认人从单店视角进入。业务离职与工作交接保留，企业授权在 IAM 管理。切换后跨标签页同步，未保存表单需要重新核对。
