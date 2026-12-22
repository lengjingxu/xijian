# 云端部署与板端主动上传（方案 + 最小落地）

状态：2026-12-22 在 `feat/xijian-cloud-ingest` 分支完成方案与最小可运行骨架，**未改动**现有 5181 常驻服务、**未合并** main，也未触碰 D 任务（`feat/xijian-face`、通讯关系文档、人脸两处接线）。

## 1. 目标与边界

目标：松果 CAM（MaixCAM2）主动用 HTTPS 把桌区帧、设备/遥测摘要、可选人脸摘要推到云端运行的席间服务；值班台也跑在云端，浏览器和手机可直接访问。不再依赖 Mac Mini 常开，也不再需要 PC 反向 SSH 拉设备。

不做：不把现有 5181 直接裸奔到公网；不重启/替换任何常驻服务；不把原始人脸图上传或写入云端人脸库；不合并 main。

## 2. 目标架构

```
┌──────────────────────┐   HTTPS + Bearer device token
│ MaixCAM2 上传器       │      POST /ingest（帧+jpeg+sha256+桌号+桌次）
│  · 取帧/busy 互斥     │      POST /ingest/heartbeat（遥测）
│  · 本地 YOLO 人头粗筛 │──────────────────────────────┐
│  · 人脸 embedding 摘要│                              │
│  · 断网落盘/重传      │                              ▼
└──────────────────────┘                    ┌──────────────────────────┐
                                            │ Caddy / nginx            │
                                            │ TLS 终止、HSTS、反代      │
                                            │ 值班台鉴权（Basic/会话）  │
                                            └──────────┬───────────────┘
                                                       │ 127.0.0.1:5167
                                                       ▼
                                            ┌──────────────────────────┐
                                            │ 云 Node 服务 server.mjs   │
                                            │  · /ingest 设备 token     │
                                            │  · station.capture/vision │
                                            │  · agent/视觉/人脸摘要     │
                                            │  · SQLite（持久卷）        │
                                            └──────────┬───────────────┘
                                                       │
                                                       ▼
                                            ┌──────────────────────────┐
                                            │ 值班台（现有 web/public） │
                                            │ 浏览器/手机 HTTPS 访问    │
                                            └──────────────────────────┘
```

### 最小落地已实现的范围

- `shift/cloud-ingest.mjs`：设备登记校验、Bearer token 恒定时间认证、上传 payload 校验（桌号白名单、JPEG 头、SHA-256、15 秒帧龄、seq、可选人脸摘要结构）、幂等去重、文件落盘/失败回滚、保留期清理、`/ingest` 与 `/ingest/heartbeat` 的 HTTP 处理。
- `shift/device/cloud-adapter.mjs` + `shift/station.mjs` 的 `ingestFrame` + `shift/floor.mjs` 的 `ingestFrame`：复用现有 `station.capture` 流程（`pending` 串行、3 秒防抖、帧龄/乱序校验、视觉→决策→`protect`→`ready`），不重构 station 主流程。`SHIFT_MODE=ingest` 时未配 `MODELBEST_API_KEY` 仍 fail-closed：落 offline，不调用视觉。
- `shift/server.mjs`：新增 `SHIFT_MODE=ingest`；`SHIFT_HOST`（默认仍 127.0.0.1）、`SHIFT_PUBLIC_HOST`、`SHIFT_PUBLIC_URL`；`/ingest*` 只在 `ingest` 模式启用，带 Origin 校验；支持既有页面既有路由。
- `shift/device/cloud-uploader.mjs`：板端上传器原型（Node），单帧上报 + 心跳 + busy 互斥 + 本地缓存。
- `shift/device/cloud_uploader.py`：板端 Python 上传器原型，复用 `maixcam2_capture.py` 的 `acquire_busy/release_busy/capture_once`，支持 `--image` 本机联调、断网缓存重传、心跳、`--once` 与 `--version`。
- `shift/cloud-ingest.test.mjs`：9 项端到端/单元测试（含临时端口拉起真实 `server.mjs`、Python 上传器 `--image` 上传）。
- `shift/deploy/`：systemd unit、Caddyfile、env 示例，供部署时替换真实域名和路径。

## 3. 现有 server.mjs 上云需要的改动（现状差距）

当前 `shift/server.mjs` 硬编码 `127.0.0.1`、Host 白名单和 `http://` Origin；下列项已落地或明确待主人拍板：

| 项目 | 现状 | 上云要求 | 本分支落地 |
|---|---|---|---|
| 监听 | `127.0.0.1:5167/5181` | 只监听回环，由反代终止 TLS | `SHIFT_HOST` 默认 `127.0.0.1`；建议 systemd 不设公网地址 |
| Host/Origin | 只认 `http://127.0.0.1:端口` | 认 `SHIFT_PUBLIC_HOST` / `SHIFT_PUBLIC_URL`，拒绝其它 Origin | 已支持；`/ingest` 无 Origin 或等于公开 Origin 才放行 |
| 设备鉴权 | 无 | Bearer device token，恒定时间比较、多设备、按桌白名单 | 已实现 `SHIFT_INGEST_DEVICES` / `SHIFT_INGEST_DEVICES_FILE` |
| 值班台鉴权 | 无（仅本机） | 反代 Basic 或登录会话（推荐反代层先挡，Node 侧后续加会话） | **待定**：需主人选择 Basic / 登录会话 / 仅 VPN；当前不要在无鉴权下暴露值班台 |
| 限流 | station 3 秒 + 单路串行 | 反代层再加 IP/设备限流（如 30 req/min） | **待部署配置**；Node 侧有 `pending/reading` 与幂等 |
| 请求体 | 16KB JSON | `/ingest` 单独 2MB 上限 | 已实现，独立于现有 16KB 路由 |
| CSP | 已有 self + blob + inline style | 反代加 HSTS；审查是否需要收紧 | 已保留；Caddy 示例加 HSTS/nosniff |
| HTTPS 终止 | 无 | Caddy（自动证书）或 nginx + certbot | 提供 `deploy/Caddyfile.example` |
| 数据目录 | `shift/data/` 相对路径 | 持久卷，0600/0700，分离 SQLite 和图片 | 支持 `STORE_DB`、`SHIFT_INGEST_DIR`、保留期 |
| 密钥 env | `MODELBEST_API_KEY`、`STORE_TOKEN` | 独立 env 文件 0600，不入库 | `deploy/shift.env.example`；已确认不打印/不落库 |
| 心跳/遥测 | 无 | `/ingest/heartbeat` 记录在线与固件/温度 | 已实现最小版（内存统计） |
| 删除/保留 | 无 | 保留期 + 按桌/按设备/按访客删除接口 | 文件保留期已实现；**访客删除接口待定** |

## 4. 上传协议（最小版）

`POST /ingest`，头：`Authorization: Bearer <device token>`、`Content-Type: application/json`。

```json
{
  "table": "T03",
  "visit": "empty:",
  "device": "cam-01",
  "telemetry": { "firmware": "...", "temp_mc": 39000, "camera_closed": true, "busy_exists_after": false },
  "face": { "count": 1, "embedding": [0.1, 0.2], "score": 0.9 },
  "frame": { "jpeg": "<base64>", "sha256": "<hex>", "at": 1797914922322, "seq": 1797914922322, "width": 640, "height": 480, "crop": [332, 264, 166, 163] }
}
```

校验：`table` 必须在设备 `tables` 白名单；`visit` 必须与当前桌次一致（否则 409）；JPEG 头 + `sha256(jpeg)` 必须匹配；`at` 与服务器时钟偏差 ≤15 秒；`seq` 非负整数；`device` 若提供必须等于 token 对应设备；同一设备/桌/帧哈希 60 秒幂等。

响应：`{ ok, acceptedAt, sha256, table, station, duplicate? }`；`station` 为 `ready|limited|unchanged|offline`。JPEG/内容永远不进日志。

`POST /ingest/heartbeat`：记录设备在线、固件、温度、可用内存等，返回服务器时间与允许桌号。`GET /ingest/me` 用于设备自检 token 与白名单。

## 5. 板端上传器设计

1. **取帧**：复用 `maixcam2_capture.py` 的 `O_EXCL /maixapp/modelbest/run/busy`（只删自己 PID、已有标记一律拒绝、finally 释放）和相机 `close()` 约定；不在板端另造一套互斥。
2. **本地预处理**：YOLO 人头粗筛（`feat/xijian-yolo` 的 `maixcam2_detect.py` 思路）判断“有无顾客经过/在桌”；人脸识别输出框、label/score 与 512 维 embedding（`maixcam2_face.py`）；上传器只带**摘要**，不带原始人脸图。
3. **上传**：HTTPS POST `/ingest`；busy 互斥（单帧处理中拒绝并发）；失败写本地缓存（0600），按退避（5 秒起，最长 300 秒，带抖动）重传；`GET /ingest/me` 可做 token/白名单自检。
4. **心跳/遥测**：每 60–120 秒 `/ingest/heartbeat`，带固件、温度、内存、已缓存帧数、最近错误（不含 token）。
5. **版本升级**：上传器声明 `--version` / 请求头；云端按设备返回建议版本；实际升级由人工/OTA 流程完成，本轮不做自动下载执行。
6. **时钟**：板载时间戳仅留档，帧龄按云端接收时间判断；服务器时钟漂移超过 15 秒直接拒绝，需 NTP。
7. **命令行原型**：`python3 shift/device/cloud_uploader.py --base-url http://127.0.0.1:<临时端口> --token <token> --table T03 --visit empty: --image shift/frames/T03-left.jpg --once`；常驻模式省略 `--image --once`，按 `--interval` 轮询抓帧。

## 6. 隐私边界（上云后）

- **桌面图像**：上传的 JPEG 是授权桌区裁剪帧（不是整店全景）；云端落盘 `${SHIFT_INGEST_DIR}/<device>-<table>-<sha前16>.jpg`，目录 0700、文件 0600；仅 `GET /picture/*` 与 `/live/frame/*` 在值班台同源访问下可取。默认保留期由 `SHIFT_INGEST_RETENTION_MS` 控制（建议 7 天，部署时由主人定）；过期为文件 mtime 清理。
- **人脸 embedding**：只上传摘要（可选 `face: {count, embedding, score}`），不传人脸原图；云端默认不建人脸库，若要复用 D 任务本地人脸库需单独评审并写进云端 SQLite/JSON；embedding 属个人信息，需最小化、加密盘/权限隔离、可删除。
- **访问控制**：值班台必须经反代鉴权（Basic 或登录会话）；`/ingest/*` 只认设备 token；`/review`、`/picture` 不应对匿名公网开放；管理操作建议限定内网/VPN 或加管理员会话。
- **删除接口（待定）**：最小版提供文件保留期清理；建议后续加 `DELETE /ingest/device/:id/frames`（撤销/清空某设备帧）、`DELETE /ingest/table/:id/frames`、以及人脸访客删除（复用 D 任务 `faceLibrary.remove(personId)`）；删除需管理员鉴权并记审计。
- **日志**：不打印 token、不把 JPEG 写入 stdout；`/ingest` 错误只返回短消息。

## 7. 部署步骤（VPS 规格 + systemd + 反代 + 回滚）

### VPS 规格（最小）
- 1 vCPU / 1GB RAM / 20GB SSD 起步即可（Node 服务 + SQLite + 少量 JPEG）；若要同时跑模型或多人访问，建议 2 vCPU / 2GB。
- Ubuntu 22.04/24.04 LTS；Node 24+；开放 80/443；Node 进程只监听 127.0.0.1。
- 云盘加密、每日备份 `/var/lib/xijian`（SQLite + ingest 目录），备份保留期与图片保留期对齐。

### 部署
1. 创建用户 `xijian` 与目录：`/opt/xijian`（代码）、`/var/lib/xijian/{ingest}`（数据，`0700`）、`/etc/xijian`（配置，`0700`）。
2. 推送代码到 `/opt/xijian`（或 `git clone` 后切到发布 tag/commit），`cd shift && npm ci --omit=dev`。
3. 写 `/etc/xijian/shift.env`（0600）：`MODELBEST_API_KEY`、`STORE_TOKEN`、`SHIFT_INGEST_DEVICES_FILE=/etc/xijian/devices.json`、`SHIFT_INGEST_RETENTION_MS`。
4. 写 `/etc/xijian/devices.json`（0600）：`[{"id":"cam-01","token":"<至少16位随机串>","tables":["T03"]}]`；每台设备独立 token，只授需要的桌号。
5. 安装 `deploy/xijian-shift.service` 到 `/etc/systemd/system/`，替换域名与路径；`systemctl daemon-reload && systemctl enable --now xijian-shift`。
6. 安装 Caddy 或 nginx，套用 `deploy/Caddyfile.example`（替换 `todo.example.com`），自动证书 + HSTS + 反代；在反代上加值班台鉴权与 `/ingest` 限流。
7. 设备端配置 `SHIFT_INGEST_URL=https://todo.example.com`、`SHIFT_DEVICE_TOKEN=<token>`、`SHIFT_UPLOAD_CACHE=/var/lib/xijian-cache`（板端本地目录），先 `--once --image` 自检，再常驻。
8. 验收：`curl /ingest/me` 用 token 返回 200、无 token 返回 401；上传一帧后 `/api` 的对应桌 `station.status` 变为 `ready`（无 Key 时 `offline` 也算链路通过）；值班台 HTTPS 正常加载；查 `/var/lib/xijian/shift.sqlite` 与 ingest 目录权限。

### 回滚
- Node：`systemctl stop xijian-shift`，切回上一 commit，`npm ci --omit=dev`，`systemctl start xijian-shift`。
- 反代：保留旧 Caddyfile/nginx 配置副本，`caddy reload` 或 `nginx -t && systemctl reload nginx`。
- 数据：SQLite 和 ingest 目录在 `/var/lib/xijian`，回滚前备份；回滚到旧代码不删数据。
- 设备：把上传器停掉（或把 `SHIFT_INGEST_URL` 指回旧 Mac 链路），云端保留最后帧仍可值班台只读查看。

## 8. 验收指标（建议）

- 上传成功率 ≥99%（正常网络）；断网恢复后 5 分钟内缓存帧清零或接近清零。
- 帧端到端延迟（采集到 station `ready`）P95 ≤ 8 秒（不含模型排队时单独统计）。
- `/ingest` 401/403/413/400 均有测试覆盖；单设备并发上传只接受一路（`busy` 或幂等）。
- 同一帧重复上传不重复调用视觉（幂等测试通过）。
- 值班台 HTTPS 首页、`/api`、`/ingest` 三者可用；无 token 访问 `/ingest` 返回 401；跨域 Origin 返回 403。
- 保留期任务按设定清理过期 JPEG；`/var/lib/xijian` 权限 0700、文件 0600。
- 安全：公网扫描看不到 5181/5167 直接监听；CSP/HSTS 头存在；日志不含 token/JPEG。

## 9. 风险与当前不能直接搬的点

- **不能直接把 5181 裸露到公网**：`server.mjs` 当前无用户登录/会话，只有 Host/Origin 防跨站；值班台里的业务操作、`/api`、`/picture`、`/review` 都依赖“仅本机”这一前提。必须先有反代鉴权或会话，再开放。
- **模型 Key 与设备 token 的保存**：云端 env/设备文件必须 0600、不进 git；设备 token 轮换与吊销需要后续接口（当前改文件后重启）。
- **SQLite 并发与备份**：单进程 SQLite 适合小门店；多实例/HA 不在本轮范围，需要加备份任务与恢复演练。
- **板端 YOLO/人脸能力来自其他分支**：`feat/xijian-yolo` 的 `maixcam2_detect.py`、`feat/xijian-face` 的 `maixcam2_face.py` 未合并进本分支；本分支上传协议已预留 `face`、`telemetry` 字段，待合并后接入，不会重复实现 D 任务。
- **HTTPS 证书/域名与公网 DNS**：需要主人提供域名并解析到 VPS；本分支只给示例配置，未申请/部署证书。
- **SLA/可用性**：单 VPS 无冗余；断网时板端缓存有容量上限策略尚未实现（当前只按文件数/失败即停），长时间断网会堆积，需要加最大缓存帧数/字节数。
- **时钟同步**：帧龄 15 秒窗口依赖云端 NTP；设备时钟漂移大时会被拒，需要板端对时或放宽/签名方案。

## 10. 验证命令

```bash
cd shift
npm test                       # 含 cloud-ingest.test.mjs（9 项）
node --test device/live-service.test.mjs device/maixcam2.test.mjs
node --test cloud-ingest.test.mjs
python3 -m py_compile device/cloud_uploader.py
```

本轮新增/修改（均在 `feat/xijian-cloud-ingest`）：
`shift/cloud-ingest.mjs`、`shift/device/cloud-adapter.mjs`、`shift/device/cloud-uploader.mjs`、`shift/device/cloud_uploader.py`、`shift/cloud-ingest.test.mjs`、`shift/station.mjs`、`shift/floor.mjs`、`shift/server.mjs`、`shift/package.json`、`shift/.gitignore`、`shift/deploy/*`、`shift/docs/cloud-ingest.md`、`README.md`。
