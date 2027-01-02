# Agenment 虚拟公司操作系统

Agenment 是一套可私有化部署的虚拟公司操作系统，围绕常规互联网公司的部门分工与多人并发协作方式构建。身份鉴权、组织编制、工单状态机、多级审批、实时账本与个人工作台均按微服务解耦设计，执行层、模型网关与虚拟化工位支持替换接入。

## 核心能力

- 身份、权限与多级审批：自然人账号与公司岗位编制解耦，支持一人跨公司兼任、飞书与 OIDC 单点登录、团队邀请入组、会话吊销、离职原子交接、部门与项目行级可见性、PostgreSQL 行级安全兜底，以及按金额和项目路由的多级分权审批与请假代理委托。
- 组织与编制：内置常规互联网公司起步模板，覆盖总经办、产品设计部、研发部、质量保障部与运营与职能部，支持从单部门起步或自由增删部门、岗位及跨部门虚拟项目组；支持真人与 AI 混编、岗位模板跨部门和跨公司复制、两层记忆沉淀与排班冲突检测。
- 工单、工作流与并发控制：接活要素不全先追问，验收标准锁死不可私改，支持同岗不同执行者互审且坚持只查不改，无实测证据禁止进入检查；提供乐观锁版本防覆盖、工作流画布编排、假数据试运行门禁与版本历史。
- 个人工作台与三维态势：默认进入「与我相关」个人收件箱聚合待审批、待复核、个人工单与通知降噪；可随时切换 Three.js 多楼层三维办公楼，后台自动降帧并在休眠唤醒后恢复上下文；实时推送采用事务发件箱、NATS JetStream、Redis 读投影缓存与 300 毫秒事件合并。

## 微服务拓扑

系统拆分为边缘网关与独立领域服务，Docker Compose 与 Kubernetes 共用同一批容器镜像与健康探针契约：

- `agenment-gateway`：边缘入口，负责会话校验、签名身份断言注入、租户与用户限流及 HTTP/WebSocket 路由。
- `identity-auth-svc`：自然人账号、SSO、跨公司成员关系、邀请入组、离职交接、审批委托与多级审批链服务。
- `ledger-realtime-svc`：事务发件箱中继、NATS 与 Redis 事件扇出、大楼快照读投影缓存、鉴权 WebSocket 与个人收件箱服务。
- `agenment-api`：核心控制面服务，承接公司、组织、项目、工单、工作流、质量闸门、交付物、密钥与执行底座调度。
- `agenment-web`：前端静态站点与 Nginx 反代层。

## 本地快速启动

```bash
# 1. 启动 PostgreSQL 16 数据库
pnpm run db:up

# 2. 安装依赖并构建全部包与微服务
pnpm install --no-frozen-lockfile
pnpm run build

# 3. 执行数据库迁移与示例公司初始化
pnpm run db:migrate
pnpm run db:seed

# 4. 启动后端服务，默认监听 3100 端口
pnpm run dev:api

# 5. 新开终端启动前端，默认监听 5179 端口
pnpm run dev:web
```

默认内置的本地体验账号为 `director@agenment.local`、`lead@agenment.local`、`qa@agenment.local` 与 `ops@agenment.local`，开发默认密码为 `agenment123`，生产部署请及时修改并启用 `AGENMENT_AUTH_MODE=production`。

## 自动化测试与冒烟验证

```bash
# 运行 PostgreSQL 端到端集成、安全与多微服务并发回归测试
pnpm test

# 运行 OpenMausBot 与 OpenMA 同场性能基准实测
pnpm run bench:adapters

# 启动后端后运行端到端冒烟脚本
chmod +x scripts/smoke.sh && bash scripts/smoke.sh
```

## 容器与 Kubernetes 部署

主分支更新或推送 `v*.*.*` 版本标签后，GitHub Actions 会自动构建 `linux/amd64` 与 `linux/arm64` 多架构镜像并发布到 GitHub Container Registry：

- `ghcr.io/agenment/agenment-gateway`
- `ghcr.io/agenment/agenment-identity-auth`
- `ghcr.io/agenment/agenment-ledger-realtime`
- `ghcr.io/agenment/agenment-api`
- `ghcr.io/agenment/agenment-web`

使用 Docker Compose 一键拉取并启动完整微服务栈（含 PostgreSQL 16、Redis 7、NATS JetStream）：

```bash
docker compose pull
docker compose up -d
```

需要从本地源码构建时执行 `docker compose up -d --build`。部署至 Kubernetes 生产集群时，调整 [deploy/k8s/namespace-and-config.yaml](./deploy/k8s/namespace-and-config.yaml) 中的密钥与域名后执行：

```bash
kubectl apply -k deploy/k8s
```

部署完成后访问 `http://127.0.0.1:5179` 进入个人工作台与三维办公楼，边缘网关位于 `http://127.0.0.1:3100`。系统默认关闭遥测，可在管理台「批准与底座」中开启内网严格模式切断全部公网外呼。

## 部署安全说明

生产或多人内网部署前，务必设置 `AGENMENT_AUTH_MODE=production`，并通过环境变量覆盖 `POSTGRES_PASSWORD`、`MASTER_SECRET_KEY`、`INTERNAL_SERVICE_SECRET`、`AGENMENT_API_TOKEN` 与 `CORS_ORIGINS`，不要在公网直接暴露内部微服务端口。

## 开源协议

本项目采用 [Apache License 2.0](./LICENSE) 开源。
