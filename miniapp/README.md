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
│   │   └── login/          # 微信一键授权手机号登录页（占位）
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

## 常用脚本

```bash
npm run dev:mp-weixin     # 开发模式编译微信小程序
npm run build:mp-weixin   # 生产构建微信小程序（输出至 dist/build/mp-weixin）
npm run typecheck         # vue-tsc 类型检查
npm run lint              # ESLint 静态检查
npm run format            # Prettier 代码格式化
```

## 语音流最小 POC

从工作台进入「打开语音流 POC」。配置、协议、关键代码讲解和真机验收清单见 [语音 POC 文档](../docs/poc/uni-app-voice-stream.md)。使用第三方 RecordApp 采集 PCM，经本项目服务端代理转写；当前不提交业务记录。
