# Agenment 虚拟公司操作系统

Agenment 是一套可私有化部署的虚拟公司操作系统，面向常规互联网公司的多人并发协作与数字员工自治场景。整套平台拆分为边缘安全网关与十个领域微服务，单机或中小团队用 Docker Compose 运行，多团队生产集群用 Kubernetes 运行，两种形态共用同一批双架构容器镜像与接口契约。

## 核心能力

身份、权限与多级审批将自然人账号与公司岗位编制分开管理。同一成员可通过飞书、企业微信或 OIDC 单点登录并在多家公司兼任不同角色，平台在服务层与 PostgreSQL Row-Level Security 两层实施部门、项目与私密数据行级隔离，支持按动作、金额和项目路由的多级审批链、请假自动委托、离职原子交接以及短期任务级密钥租约代签。

执行闭环与资产管理以真实沙箱和对象存储为基础。研发类任务自动分配独立 Git worktree 分支并做路径重叠预警与 `git merge-tree` 冲突预检，质量闸门按研发、产品、设计与运营岗位差异化运行并回写 GitHub、GitLab、Gitee 的 CI 状态。交付成品与验收证据写入 S3 兼容对象存储，支持图片划区批注自动返工、PDF、表格、视频与代码 Diff 在线预览以及内容寻址虚拟文件空间。定时排班由分布式防重入 Cron 调度器驱动，工作流引擎支持多步嵌套并行分支与真实异步产物挂起续跑。

频道协作与数字员工自治围绕独立讨论、主动接活、主动干活和主动闭环运转。频道与工单评论流支持多智能体带只读工具独立举证讨论，按议题澄清、举证、质询、共识草案和定稿五步收敛，并受轮次上限、预算上限与观点重复度检测约束，真人可随时插话改向。编排引擎监听频道行动项、待办池、外部事件和上游交接四类信号，通过能力与负载路由配合分布式乐观锁自主认领或自动拆单，支持点对点跨岗位协作、同组工程师互审、暂缓与取消原因记录、审批修订验收标准版本化以及父目标自动巡检结项。执行层提供同工作区防撞车 FIFO 队列、暂停、转向、毫秒级急停与不阻塞队列的人机交接协议。

图谱记忆、模型风控与多端生态补齐长期治理能力。记忆系统按公司手册、项目上下文、岗位共享技能与个人私有四层隔离，支持混合语义检索、矛盾覆盖、过期归档压缩与人工晋升，并内建版本化 Skill 与 MCP 资产中心及操作示范固化为技能能力。模型风控层提供公司、部门、项目、发起人和岗位五级预算自动降级熔断、动作二次审核模型初筛与外发 DLP 扫描脱敏。执行底座同时支持 OpenMausBot、OpenMA、ACP 协议与 Claude Code、Codex CLI、OpenCode 编程代理，并提供持久化可观察、可随时接管的虚拟桌面与浏览器沙箱，以及面向桌面端全双工语音急停、屏幕覆盖层指引和移动端伴侣的深度链接聚合接口。

## 微服务拓扑

系统由边缘网关、十个核心领域微服务、控制面协调服务与前端站点组成，配合 PostgreSQL 16、Redis 7、NATS JetStream 和 RustFS S3 对象存储运行：

- `agenment-gateway`：边缘入口，负责会话校验、签名身份透传、租户与用户限流及 HTTP 与 WebSocket 路由。
- `identity-auth-svc`：自然人账号、SSO、多公司成员关系、邀请入组、离职交接、审批委托与多级审批链。
- `org-directory-svc`：组织编制概览、跨部门虚拟项目组、排班冲突检测与分布式防重入 Cron 调度。
- `collab-channel-svc`：项目与公司频道、工单评论流、语义回应信号与多智能体独立举证讨论引擎。
- `orchestration-svc`：四类任务信号池、能力匹配自主认领锁、自动拆单、点对点协作、依赖环检测、验收标准版本修订与父目标看护。
- `runtime-exec-svc`：代码仓绑定、真实 Git worktree 与冲突预检、岗位差异化沙箱质量闸门、FIFO 队列、急停、人机交接与持久化可接管虚拟桌面。
- `artifact-vault-svc`：S3 兼容对象存储与本地内容寻址资产仓库、在线预览、划区批注返工、虚拟文件空间与 Git PR 和 CI 回写。
- `knowledge-memory-svc`：四层隔离图谱记忆、混合检索、过期压缩与晋升、Skill 与 MCP 资产中心及 Demo-to-Skill 固化。
- `model-gateway-svc`：五级企业与 BYOK 预算自动降级熔断、动作二次审核模型初筛与外发 DLP 扫描。
- `ledger-realtime-svc`：不可变追加式审计账本、事务发件箱中继、NATS 与 Redis 跨副本扇出、读投影缓存、300 毫秒事件合并推送与个人收件箱。
- `integration-bridge-svc`：飞书、企业微信与 Webhook 双向通道、带自动代理委托的定向审批卡片、全双工语音急停、屏幕覆盖层指引与桌面和移动端伴侣聚合流。
- `agenment-api`：数据库迁移初始化、备份恢复、公司与工单主状态机、工作流引擎与运行时对账服务。
- `agenment-web`：个人工作台、三维公司态势驾驶舱、频道自治中枢与生态管理前端。

## 本地开发启动

```bash
# 1. 启动 PostgreSQL 16 数据库
pnpm run db:up

# 2. 安装依赖并构建全部包与微服务
pnpm install --no-frozen-lockfile
pnpm run build

# 3. 执行数据库迁移与示例公司初始化
pnpm run db:migrate
pnpm run db:seed

# 4. 启动内嵌全服务后端，默认监听 3100 端口
pnpm run dev:api

# 5. 新开终端启动前端，默认监听 5179 端口
pnpm run dev:web
```

本地体验账号为 `director@agenment.local`、`lead@agenment.local`、`qa@agenment.local` 与 `ops@agenment.local`，开发默认密码为 `agenment123`。生产环境请修改密码并设置 `AGENMENT_AUTH_MODE=production`。

## 自动化测试与验证

```bash
# 运行覆盖全部阶段微服务、安全隔离、RLS、并发锁与工作流的端到端集成测试
pnpm test

# 运行执行底座性能基准测试
pnpm run bench:adapters

# 启动后端后运行端到端冒烟脚本
chmod +x scripts/smoke.sh && bash scripts/smoke.sh
```

## 容器与 Kubernetes 部署

主分支合入或推送 `v*.*.*` 标签后，GitHub Actions 自动构建 `linux/amd64` 与 `linux/arm64` 双架构镜像并发布至 GitHub Container Registry，覆盖网关、十个领域服务、核心 API 与前端共 13 个镜像包。

使用 Docker Compose 启动完整微服务栈（含 PostgreSQL 16、Redis 7、NATS JetStream 与 RustFS S3）：

```bash
docker compose pull
docker compose up -d
```

从本地源码构建运行请执行 `docker compose up -d --build`。部署至 Kubernetes 生产集群时，替换 [deploy/k8s/namespace-and-config.yaml](./deploy/k8s/namespace-and-config.yaml) 中的密钥与域名后执行：

```bash
kubectl apply -k deploy/k8s
```

启动完成后访问 `http://127.0.0.1:5179` 进入个人工作台与三维办公楼，边缘网关监听 `http://127.0.0.1:3100`。系统默认关闭遥测，可在「批准与底座」中开启内网严格模式阻断全部公网外呼。

## 部署安全说明

生产或多人内网部署前，务必设置 `AGENMENT_AUTH_MODE=production`，并通过环境变量覆盖 `POSTGRES_PASSWORD`、`MASTER_SECRET_KEY`、`INTERNAL_SERVICE_SECRET`、`AGENMENT_API_TOKEN`、`S3_ACCESS_KEY`、`S3_SECRET_KEY` 与 `CORS_ORIGINS`，不要向公网直接暴露内部微服务端口。

## 开源协议

本项目采用 [Apache License 2.0](./LICENSE) 开源。
