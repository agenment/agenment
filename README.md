# Agenment 虚拟公司操作系统

Agenment 是一套可私有化部署的虚拟公司操作系统，围绕常规互联网公司的部门分工与协同方式构建。组织编制、工单状态机、工作流编排与不可变审计账本四套控制面为自研实现，执行层、模型网关与虚拟化工位均支持替换接入。

## 核心能力

- 组织与编制：内置常规互联网公司起步模板，覆盖总经办、产品设计部、研发部、质量保障部与运营与职能部，支持从单部门起步或按需自由增删部门与岗位；支持真人与 AI 混编、岗位模板跨部门和跨公司复制、个人记忆与公司手册两层沉淀、排班冲突检测及考核对比。
- 工单与工作流：接活要素不全先追问，验收标准锁死不可私改，异岗复核且只查不改，无实测证据禁止进入检查；提供工作流画布编排、假数据试运行门禁、版本历史，以及定时、Webhook 和消息触发。
- 运转与管控：涵盖对外动作批准线、员工卡住主动提醒、交付物版本库、成本账与月度预算超限停派、文件资源锁与合并冲突检查、密文密钥保管与删人自动吊销、多公司数据隔离以及追加式不可变审计账本。
- 三维态势与底座：Three.js 多楼层三维办公楼由真实账本事件驱动，超期未上报自动变灰标未知；配套项目管理、工作事项看板、飞书日常入口与语音派活，支持 OpenMausBot 与 OpenMA 双协议热切换、PVE 或 Docker 虚拟化工位、整机备份恢复、崩溃幂等回放和 Docker Compose 私有化部署。

## 本地快速启动

```bash
# 1. 启动 PostgreSQL 16 数据库
pnpm run db:up

# 2. 安装依赖并构建全部包
pnpm install --no-frozen-lockfile
pnpm run build

# 3. 执行数据库迁移与示例公司初始化
pnpm run db:migrate
pnpm run db:seed

# 4. 启动调度中心后端服务，默认监听 3100 端口
pnpm run dev:api

# 5. 新开终端启动前端，默认监听 5179 端口
pnpm run dev:web
```

## 自动化测试与冒烟验证

```bash
# 运行 PostgreSQL 端到端集成与安全回归测试
pnpm test

# 运行 OpenMausBot 与 OpenMA 同场性能基准实测
pnpm run bench:adapters

# 启动后端后运行端到端冒烟脚本
chmod +x scripts/smoke.sh && bash scripts/smoke.sh
```

## 容器部署

主分支更新或推送 `v*.*.*` 版本标签后，GitHub Actions 会自动构建 `linux/amd64` 与 `linux/arm64` 多架构镜像并发布到 GitHub Container Registry：

- `ghcr.io/agenment/agenment-api`
- `ghcr.io/agenment/agenment-web`

直接拉取预构建镜像启动：

```bash
docker compose pull
docker compose up -d
```

需要固定版本时，可先设置 `AGENMENT_IMAGE_TAG=v1.0.0` 或 `AGENMENT_IMAGE_TAG=sha-<commit>` 再拉取启动。需要从本地源码构建时，执行：

```bash
docker compose up -d --build
```

部署完成后访问 `http://127.0.0.1:5179` 进入三维办公楼与管理台，后端接口位于 `http://127.0.0.1:3100`。系统默认关闭遥测，可在管理台「批准与底座」中开启内网严格模式，切断全部公网外呼。

## 部署安全说明

当前版本面向本地体验与受控内网部署，接口角色切换通过请求头完成，尚未接入正式登录与会话令牌，请勿将后端端口直接暴露在公网。生产或多人内网环境部署前，请通过环境变量覆盖 `POSTGRES_PASSWORD`、`MASTER_SECRET_KEY` 与 `CORS_ORIGINS`。

## 开源协议

本项目采用 [Apache License 2.0](./LICENSE) 开源。
