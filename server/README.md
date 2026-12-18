# Store Copilot Server

基于 **Node.js 22 + TypeScript + NestJS (Fastify) + PostgreSQL (Prisma) + Redis (ioredis)** 的核心服务端骨架。

## 已内置能力

- **基础配置**：`@nestjs/config` + `zod` 启动期环境变量强校验（`src/config/`）
- **数据库与缓存**：Prisma PostgreSQL（`src/infra/prisma/`）与 `ioredis` Redis（`src/infra/redis/`，含 JSON 存取与分布式锁）
- **统一响应**：`TransformResponseInterceptor` 统一返回 `{ code, message, data, requestId, timestamp }`，支持 `@SkipResponseWrap()`
- **统一异常**：`AllExceptionsFilter` 统一处理 `BusinessException`、`HttpException`、Prisma 异常与未知异常
- **日志与追踪**：`nestjs-pino`（`pino-http`）结构化 JSON 日志、开发环境彩色美化、敏感字段脱敏、`x-request-id` 与 `AsyncLocalStorage` 上下文透传
- **参数校验**：全局 `ValidationPipe`（自动类型转换、禁止未声明字段、字段级错误聚合输出）
- **健康检查与 API 文档**：`/api/v1/health/live`、`/api/v1/health/ready`（检查 PG + Redis）、`/api/v1/docs`（Swagger）
- **Docker 环境**：多阶段 `Dockerfile`、`docker-compose.yml`（全套启动）及 `docker-compose.deps.yml`（仅启 PG + Redis 供本地开发）

## 本地开发

```bash
# 1. 复制环境变量
cp .env.example .env

# 2. 启动本地 PostgreSQL & Redis
docker compose -f docker-compose.deps.yml up -d

# 3. 安装依赖并生成 Prisma Client
npm install
npm run prisma:generate

# 4. 启动开发服务
npm run dev
```

## 全套 Docker 启动

```bash
docker compose up -d --build
```

## 常用脚本

```bash
npm run typecheck   # TypeScript 类型检查
npm run lint        # ESLint 检查
npm run test        # Jest 单元测试与骨架集成测试
npm run build       # 构建生产产物
```

## 语音流最小 POC

开发开关 `VOICE_POC_ENABLED=true` 注册 `/api/poc/voice`，将小程序 PCM 流在内存中转发至 Fun-ASR，主备模型分别绑定对应的热词表。默认关闭，生产环境禁止启用。配置、开发令牌边界及验证见 [语音 POC 文档](../docs/poc/uni-app-voice-stream.md)。
