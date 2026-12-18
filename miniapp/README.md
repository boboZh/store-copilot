# Store Copilot MiniApp

基于 **uni-app（Vue 3 + TypeScript + Vite + Pinia，CLI 模式）** 的微信小程序接入端骨架。

## 目录结构

```text
miniapp/
├── src/
│   ├── api/                # 后端 API 封装（已内置 /health/live 连通性探测）
│   ├── config/             # 运行时环境变量配置
│   ├── pages/
│   │   ├── home/           # 门店工作台（后续承载工作流 A / B 入口）
│   │   ├── todo/           # 统一跟进待办（后续承载双端分层视图）
│   │   ├── mine/           # 个人与多店切换页
│   │   └── login/          # 微信登录、首次手机号绑定及企业选择
│   ├── stores/             # Pinia 状态管理（app 网络状态、user 会话与多店上下文）
│   ├── types/              # 与 server 对齐的响应类型与 PRD 5.4 固定枚举
│   ├── utils/              # 统一请求封装（Bearer/tenant/requestId/401）与本地存储
│   ├── App.vue
│   ├── main.ts
│   ├── manifest.json       # 微信小程序配置（需填写实际 appid）
│   ├── pages.json          # 页面路由与 3-Tab 配置
│   └── uni.scss            # 全局样式变量
├── .env.example
├── .env.development
├── .env.production
├── package.json
├── tsconfig.json
└── vite.config.ts
```

## 本地开发

```bash
# 1. 安装依赖（Node.js >= 22.18.0）
npm install

# 2. 启动微信小程序实时编译
npm run dev:mp-weixin
```

编译产物位于 `dist/dev/mp-weixin`，使用 **微信开发者工具** 导入该目录即可预览与真机调试（上线前请在 `src/manifest.json` 的 `mp-weixin.appid` 中填入正式 AppID）。

## 登录与服务地址

在 `.env.development.local` 或 `.env.production.local` 中分别配置两个前缀，修改后重新编译。真机联调请使用设备可达的地址，生产环境的 example.com 需替换为已配置的小程序合法域名。

| 变量 | 开发默认值 | 用途 |
| --- | --- | --- |
| `VITE_API_BASE_URL` | `http://127.0.0.1:3000/api/v1` | 默认业务请求，例如 `/health/live` |
| `VITE_IAM_BASE_URL` | `http://127.0.0.1:8080/api` | `service: 'iam'`，微信登录追加 `/auth/wechat/login` |

登录和绑定遵循[微信小程序登录请求响应契约](../docs/微信小程序登录请求响应契约.md)。初次登录向 `POST /api/auth/wechat/login` 提交 `{ code }`。两个接口均按 HTTP 200 响应的 `status` 继续流程。

- `BINDING_REQUIRED` 显示手机号授权按钮。授权成功后获取新的微信登录凭证，向 `POST /api/auth/wechat/bind` 提交 `{ code, phone_code }`。
- `TENANT_SELECTION_REQUIRED` 展示非空企业列表。选定后重新获取微信登录凭证，向登录接口提交 `{ code, tenant_id }`。绑定后选择企业无需再次授权。
- `SUCCESS` 保存访问令牌、刷新令牌、访问令牌过期时间和已选企业，进入工作台。用户资料和门店由业务接口另行提供。退出时清除本地会话。

HTTP 4xx 和 5xx 由请求层按 `code` 转换为提示信息。当前未接入自动刷新，启动时访问令牌过期或业务请求返回 401 会重新登录。

运行 `node --test test/auth.test.cjs` 验证模拟登录。

## 常用脚本

```bash
npm run dev:mp-weixin     # 开发模式编译微信小程序
npm run build:mp-weixin   # 生产构建微信小程序（输出至 dist/build/mp-weixin）
npm run typecheck         # vue-tsc 类型检查
npm run lint              # ESLint 静态检查
npm run format            # Prettier 代码格式化
```

## 语音流最小 POC

开发版从工作台「语音录入」或登录页「开发调试 · 语音录入」进入。配置、协议、关键代码讲解和真机验收清单见 [语音 POC 文档](../docs/poc/uni-app-voice-stream.md)。使用第三方 RecordApp 采集 PCM，经本项目服务端代理转写；当前不提交业务记录。
