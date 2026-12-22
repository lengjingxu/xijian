# 席间：设备、Web 服务、PC 后台之间通讯关系（可实现说明）

状态：2026-12-22，基于 `feat/xijian-face`（PR #4）当前实现。本文只描述现有可运行链路与安全边界，不改变默认行为。

## 1. 总览

```
                       ┌──────────────────────────────────────────────┐
                       │ PC / Mac Mini（本机后台）                    │
                       │  shift/server.mjs（Node，默认 5167，线上 5181）│
                       │  · HTTP 服务：值班台页面 + /api + 图片       │
                       │  · floor/station：复查、决策、protect        │
                       │  · live-service：取帧、云端视觉、人脸库      │
                       │  · SQLite：业务台账 / station / review       │
                       └───────┬───────────────────────┬──────────────┘
                               │                       │
              主机主动发起 SSH │                       │ HTTPS 出站（仅服务端）
              （主=客户端）    │                       │ Authorization: Bearer <MODELBEST_API_KEY>
                               ▼                       ▼
                 ┌──────────────────────┐      ┌────────────────────────┐
                 │ 松果 CAM MaixCAM2     │      │ 云端 API               │
                 │ 10.228.11.1（root）   │      │ api.modelbest.cn       │
                 │ /tmp/xijian-maixcam2/ │      │ MiniCPM-V-4.7-35B-A3B  │
                 │  *.py + /root/models  │      │ MiniCPM5-15B-A2.5B     │
                 └──────────────────────┘      └────────────────────────┘

浏览器（值班台）──同源 HTTP──▶ http://127.0.0.1:<端口>/
  轮询 GET /api、图片 GET /live/frame/T0x、操作 POST /api 等
```

核心事实：板子不主动向主机推送 HTTP；所有板端采集/识别由主机经 SSH 调起脚本完成，返回 JSON（人脸/检测）或 JSON+base64 JPEG（抓帧）。浏览器只访问本机 Node 服务，不直接访问板子或云端，也拿不到密钥。

## 2. 松果 CAM（MaixCAM2，10.228.11.1）

- 地址与登录：`root@10.228.11.1`，无密码交互，使用 `ssh -o BatchMode=yes -o ConnectTimeout=3 -o LogLevel=ERROR root@10.228.11.1 ...`。主机是 SSH 客户端，板子是被动执行端，不监听业务 HTTP。
- 脚本落点：主机把 `shift/device/*.py` 通过 SSH 的标准输入写到板端 `/tmp/xijian-maixcam2/` 并 `chmod 755`，再用 `python3 /tmp/xijian-maixcam2/<script>.py ...` 执行。
- 现有脚本与协议：
  - `capture.py`：单帧抓取。stdout 输出 `XIJIAN_CAPTURE_BEGIN {json}` + base64 JPEG + `XIJIAN_CAPTURE_END`；JSON 含 `ok/sha256/width/height/captured_at_ms/camera_closed/busy_acquired/busy_released/busy_exists_after` 等。主机校验 `sha256` 一致、`camera_closed=true`、busy 已释放，再由 Mac 侧 FFmpeg 裁剪选区。失败时输出 `XIJIAN_CAPTURE_JSON {json}`。
  - `detect.py`（任务 B 分支 `feat/xijian-yolo` 提供）：板端 YOLO 粗筛，stdout 输出 `XIJIAN_DETECT_JSON {json}`（或 `XIJIAN_DETECT_BEGIN` + 二进制帧），含 `objects/detect_ms/camera_closed/busy_*`。本分支未内置该文件；合并后由 `live-service` 的 `detectRun` 注入。
  - `face.py`：`nn.FaceRecognizer` 人脸检测+512 维 embedding，模型 `/root/models/yolo11s_face.mud` + `/root/models/insghtface_webface_r50.mud`，stdout 输出一行 `XIJIAN_FACE_JSON {json}`，含 `faces[{x,y,w,h,score,label,class_id,embedding}]`、`camera_closed/busy_*`、`detect_attempts`。支持 `--image PATH` 对板上图片/空画面测试，支持 `--faces/--save-faces/--enroll`。
  - `local_vlm.py`（可选）：板端 SmolVLM-256M 本地视觉，输出 `XIJIAN_LOCAL_VLM {json}`，仅作无云端 Key 的能力验证，生产主链路仍走云端视觉。
- 资源互斥约定（所有板端相机/模型脚本一致）：先以 `O_CREAT|O_EXCL` 创建 `/maixapp/modelbest/run/busy` 并写入自己 PID；已有标记一律拒绝且不删除；`finally` 中仅删除自己 PID 对应的标记；相机用完立刻 `close()`；异常也需释放并回报 `busy_exists_after`。主机串行调用相机相关动作（`live-service` 的 `withCamera` 队列），取帧与人脸不会同时抢相机。
- 主机侧加密校验收：JPEG 返回后校验 `sha256`（板端与主机一致）、`camera_closed`、`busy_released`、`busy_exists_after=false`；未通过则整帧/整结果丢弃或降级。
- 人脸识别失败、无脸、超时、SSH 断开、busy 冲突：`live-face` 捕获后返回 `{degraded:true, faces:[], summary:null, error}`；`live-service` 仅记录 `face.status=failed` 并写 `/api`，不阻断取帧、云端视觉、决策或 review。

## 3. Mac Mini 上的 Node 服务（PC 后台）

入口 `shift/server.mjs`（`npm start` / `node server.mjs`）。默认端口 `PORT=5167`；双击 `启动席间.command` 时 `PORT=5181`。监听地址固定 `127.0.0.1`，Host 必须是 `127.0.0.1:<端口>`，带 `Origin` 的请求必须等于 `http://127.0.0.1:<端口>`，否则 403。服务启动时还会 `ffmpeg -version` 自检；`shift/data/` 以 0700 创建，`umask 077`。

启动模式 `SHIFT_MODE`：

| 模式 | 取帧来源 | 云端调用 | 说明 |
|---|---|---|---|
| `replay`（默认） | 内置前厅样本/校准图 | 不发送新图 | 离线演示与回归 |
| `cloud` | 历史样本 | 仅显式点击/已保存记录 | 验收入口 |
| `live` | MaixCAM2 实机经 SSH 取帧 | 有 `MODELBEST_API_KEY` 才发 | 实机值班台；无 Key 时 station 落 offline，不伪造 |

一次 live 取帧到出建议的链路：

1. 浏览器或 station 定时器触发 `POST /live/refresh/T0x` 或内部 `camera()`；`live-service.capture` 经 `withCamera` 串行队列调用 `maixcam2.mjs`：SSH 安装/运行 `/tmp/xijian-maixcam2/capture.py`，取 640×480 JPEG，校验后 FFmpeg 裁剪登记选区，生成 `digest/seq/at`。
2. 若 `SHIFT_FACE=1`，同一取帧完成后后台触发 `live-face.run()`（仍走 `withCamera` 队列，不阻塞取帧返回）：SSH 运行 `face.py` 取 embedding，交给 `createFaceLibrary().identify(embedding, {at, tableKey, visitId})`，摘要写 `faceRecords`，并通过 `station.attachFace(id, summary, visit)` 挂到当前桌次 `station.result.face`。新客自动建档，`visitCount>=2` 返回「回头客 第 N 次到访」，同一次到访 30 分钟时间窗/同 visit 不重复计数。
3. `station` 对帧做校验（桌次、帧龄≤15s、seq 递增、标定版本）后，调用 `authorize`：桌号白名单、帧哈希、相机已释放、busy 已清除；通过才允许把当前裁剪帧交给视觉模型。
4. 云端视觉 `live-vision.mjs` 以 `Authorization: Bearer <MODELBEST_API_KEY>` POST `https://api.modelbest.cn/v1/chat/completions`，模型 `MiniCPM-V-4.7-35B-A3B`，返回结构化 facts（clear/occupied/dirty/evidence）。
5. 业务决策 `agent.mjs`（`MiniCPM5-15B-A2.5B`，`https://api.modelbest.cn/v1/chat/completions`）只接收事实+桌次/订单摘要；端侧 `protect()` 做保守拦截（不自动派单/关单/扣款），`station` 将结果与 input/decision/final/model/ms/raw 写 SQLite。
6. `/api` 只输出白名单视图：tables/stations/camera 摘要/face 摘要；不含原始 embedding、不含密钥、不返回 JPEG 字节。

启动时默认读取的环境变量（均只从服务进程环境取，不写日志、不进仓库）：

- `MODELBEST_API_KEY`：云端视觉/决策鉴权；只服务端持有。
- `SHIFT_MODE`、`PORT`、`SHIFT_CAMERA_HOST`（默认 10.228.11.1）、`SHIFT_CAMERA_USER`（root）、`STORE_DB`、`STORE_TOKEN`。
- `SHIFT_FACE=1`、`SHIFT_FACE_DB`（默认 `data/faces.json`）、`SHIFT_FACE_SAMPLES`（离线回放，默认 `data/face-samples.json`，`off` 可关）。

持久化位置（均位于 `shift/data/`，已被 `.gitignore` 忽略，权限 0700/0600）：

- `data/verified-<mode>.sqlite`（可用 `STORE_DB` 改）：floor/engine 的 orders、epoch、imports、regions、station、feed、receipts 等表；记录结构化桌况、建议与回执，不存原始图片。
- `data/faces.json`（`SHIFT_FACE_DB`）：归一化 embedding、访客号、到访次数、首次/最近到访、桌次历史；不存原始人脸图。
- `data/maixcam2/*.jpg`：live 取帧原图（`saveDir`），仅本机调试存档。
- `data/inference/*.json`：`/review/<id>/run` 的手动重识别结果。
- `data/face-samples.json`：离线回放可选输入（非运行产物）。
- 离线一期 `phase1/manager` 使用独立临时库/目录，不复用以上生产文件。

## 4. 浏览器值班台（Web 服务页面）

- 入口：同一台机器浏览器打开 `http://127.0.0.1:5181/`（或 5167）。页面资源 `public/index.html`、`public/app.js`、`public/app.css` 等由同一个 Node 服务提供，属同源。
- `/api`：主界面每 500ms 轮询一次 `GET /api`（`web/app.jsx` `request()`）；交互操作 `POST /api` 带 `Origin: http://127.0.0.1:<端口>` 与 JSON。
- 图片：`GET /live/frame/T0x`（live 模式返回当前桌最近裁剪帧，`private, no-store`、`Cross-Origin-Resource-Policy: same-origin`）；回放/历史图走 `/picture/...`、`/calibration/...`、`/review/<id>/original|input`。
- 操作接口：`POST /live/refresh/T0x`（立即取帧，同源+JSON，受 station 3 秒限频）、`POST /assess/T0x`（需 Key、同源、`x-visit` 头）、`/review/*`（样本核验，只接受登记样本哈希；`recognize` 仅在服务端有 Key 时调用云端）、`/face/export`、`/face/remove`、`/face/clear`（人脸库管理，同源校验）。
- 访问边界：服务只监听 `127.0.0.1`；每个请求校验 `Host` 与可选 `Origin` 都为 `http://127.0.0.1:<端口>`。外部设备/公网不能直接访问；浏览器也不可能通过页面读取 `MODELBEST_API_KEY` 或 `data/` 文件。
- 离线一期店长页（`phase1/manager`）是另一个独立的本机 HTTP 服务：随机端口 + 一次性邀请链接 + Bearer session，页面只读 `/view` 与提交回执，不接板子/云端/人脸原图；人脸提示在 `SHIFT_FACE=1` 时由本地样本/库计算后只输出安全摘要。

## 5. 云端 API

- 仅 Node 服务端在需要时直接出站调用 `https://api.modelbest.cn/v1/chat/completions`：
  - 视觉：`shift/device/live-vision.mjs`，模型 `MiniCPM-V-4.7-35B-A3B`，仅发送经 authorize 的当前裁剪帧 base64 + 固定提示词。
  - 决策：`shift/agent.mjs`，模型 `MiniCPM5-15B-A2.5B`，只发送结构化事实与订单/桌次摘要，不发图片。
  - 复核/历史：`shift/review.mjs`、`shift/review-route.mjs` 使用 `MODELBEST_API_KEY`。
- Key 只从服务进程环境变量 `MODELBEST_API_KEY` 读取；不写入前端、不进入 `/api` 响应、不落盘、不打印。拦截校验：`recognizeLive` 会对响应文本做 `includes(key)` 检查，异常即抛错，防止误回显。
- 出站请求直连 HTTPS，不走浏览器、不经板子。无 Key 时所有云端调用 fail-closed（视觉/决策不发起，station 落 offline）。

## 6. 远程查看 / 远程运维（现状与可选方案）

现状与安全边界：服务只监听 `127.0.0.1:5181`（默认 5167），并强制 Host/Origin 为该本机地址；当前设计是“本机单店长/值班台”，没有公网鉴权。本机 `sshd`（launchd `com.openssh.sshd`）当前未运行。任何情况下都不要把 5181 改成 `0.0.0.0` 或直接端口映射到公网。

可选方案（按推荐程度，均不改默认安全边界）：

1. **SSH 本地端口转发（最小改动，需先启用本机 sshd）**
   - 在外部电脑执行：`ssh -L 5181:127.0.0.1:5181 leng@<主机>`，然后本机浏览器打开 `http://127.0.0.1:5181/`。
   - 需主人显式在 Mac 打开“系统设置 → 通用 → 共享 → 远程登录”（或在受控内网启用 sshd），并建议仅密钥登录、禁用密码、绑定内网/WireGuard/Tailscale；隧道期间流量经加密 SSH，Node 服务仍只认本机。
   - 局限：本机需开机、ssh 可达；本地端口冲突时换 `-L 5182:127.0.0.1:5181`。当前主机 sshd 未开，需要主人决定是否启用。
2. **通过 Cindy 好友远程电脑查看**
   - 用 Cindy 的“好友/远程电脑”能力让另一台已登录同账号的电脑在 Cindy 内操作/查看本机桌面或浏览器窗口（相当于远程操作本机浏览器）。
   - 约束：仅同一 Cindy 账号、经主人授权；不暴露 5181，不改变服务监听；敏感页面（含顾客图像、人脸提示）仍只在本机浏览器渲染，需保证远程会话可信、用完断开。该能力的具体入口与授权弹窗以 Cindy 客户端为准。
3. **反代 + 鉴权（仅方案，暂不实施）**
   - 若未来需要手机/多终端公网访问，建议：Node 仍只监听 127.0.0.1；前置 Caddy/nginx 终止 TLS 并加登录会话或至少 Basic Auth + IP 限流 + 管理员会话；值班台所有写操作加 CSRF/Origin 校验并保留审计；人脸管理接口限定管理员/VPN 内。不要直接给 5181 加端口映射或明文暴露。
   - 或者采用分支 `feat/xijian-cloud-ingest`（PR #7）的云端部署方案；但那会改变取帧架构（板端主动上传），需主人单独拍板，且目前未合并。

远程查看的验收要点：外部只能访问反代/隧道入口；直接访问 `http://<主机公网IP>:5181/` 必须不可达；`/api` 不泄露密钥/embedding；远程会话断开后不保留 Cookie/凭证。

## 7. 现有实现文件索引

- 服务入口与路由：`shift/server.mjs`、`shift/review-route.mjs`、`shift/floor.mjs`、`shift/station.mjs`、`shift/agent.mjs`。
- 板端适配：`shift/device/maixcam2.mjs` + `maixcam2_capture.py`、`shift/device/maixcam2-face.mjs` + `maixcam2_face.py`、`shift/device/live-service.mjs`、`shift/device/live-face.mjs`、`shift/device/live-vision.mjs`。
- 人脸库：`shift/phase1/agent/face-revisit.mjs`（核心）、`shift/phase1/agent/face-library.mjs`（持久化适配）、`shift/face-revisit.mjs`（station 插件）、`shift/phase1/host/offline-face.mjs`（离线回放）。
- 前端：`shift/web/app.jsx`、`shift/web/context.jsx`、`shift/web/camera.jsx`、`shift/web/review.jsx`（构建产物 `shift/public/`）。
- 离线一期：`shift/phase1/host/*`、`shift/phase1/agent/*`、`shift/phase1/manager/*`。
