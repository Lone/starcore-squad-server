# 星河奇兵 (`ant-server`) V2.0 服务端

基于 **Node.js 20+ / TypeScript / Fastify 5 / Prisma / SQLite (WAL)** 的轻权威游戏后端，服务于《星河奇兵》微信小游戏客户端（`ant-app`）。

## 核心职责

- 微信 `wx.login` (`code2Session`) 鉴权与 JWT 会话签发（开发环境支持 `ENABLE_DEV_LOGIN=true` 联调）
- 权威时间戳与惰性体力恢复（每 6 分钟 +1，上限随中央能源核心升级）
- 单次战斗票据（`battle/start` 预扣体力、`battle/finish` 结算与失败退还、防重放）
- 定向关卡材料掉落 + **PRD 渐进保底计数**（保证不脸黑）
- 4 栋 V2.0 基地建筑（中央能源核心离线体力包/晶核、能源研究站材料合成、战术补给工坊每日限量道具与超频模块、星际通讯塔委托扩展）
- 按进度分层并做可达性校验的每日任务与建设委托
- 激励广告分场景每日频控、冷却与 `requestId` 幂等发奖（含永久解锁星域 / 关卡）
- 真实排行榜（进度 / 星数 / 无尽）

## 本地开发

```bash
cp .env.example .env
npm install
npx prisma generate
npx prisma db push
npm run dev
```

## 验证与模拟

```bash
npm run typecheck
npm run build
npm test
npm run sim:economy
```

## 生产部署 (`xhqb.chunziwang.com`)

1. 服务器准备 Node.js 22+、`systemd` 与 Nginx（SSL 证书位于 `/etc/nginx/ssl/xhqb.chunziwang.com_bundle.crt` 与 `.key`）。
2. 克隆仓库至 `/opt/xhqb/ant-server`，创建数据目录 `/opt/xhqb/data`，复制 `.env.example` 为 `.env` 并填入：
   - `NODE_ENV=production`
   - `PORT=3180`
   - `DATABASE_URL="file:/opt/xhqb/data/prod.db"`
   - `JWT_SECRET`（强随机字符串）
   - `WX_APP_ID` / `WX_APP_SECRET`
   - `ENABLE_DEV_LOGIN=false`（仅联调期可临时为 `true`，正式上线前必须关闭）
3. 安装 `systemd` 服务：
   ```bash
   sudo cp deploy/xhqb-server.service /etc/systemd/system/xhqb-server.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now xhqb-server
   ```
4. 安装 Nginx 配置：
   ```bash
   sudo cp deploy/nginx-xhqb.chunziwang.com.conf /etc/nginx/conf.d/xhqb.chunziwang.com.conf
   sudo nginx -t && sudo systemctl reload nginx
   ```
5. 后续更新部署：
   ```bash
   chmod +x deploy/deploy.sh
   ./deploy/deploy.sh
   ```
