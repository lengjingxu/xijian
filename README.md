# 席间 · 店长助手

## 一期离线午市

使用 Node.js 26.12+。在 `shift` 运行 `npm run manager`，打开终端中仅本机有效的一次性链接，点「下一条建议」查看接待、送达、离席、私下核款与桌面复查。只记已阅，店长自行判断。模拟无需设备、账号、密钥、网络或模型费用。使用 Ctrl+C 结束。详见[运行、隔离和验收说明](shift/phase1/README.md)。

以下为原验收入口。它与一期完全分开，保留旧云接口和旧操作，仅用于历史复验。

## 桌况与订单联合研判验收版

本地验收候选版，未替换 v1.0.0。解压后在 Apple 芯片 Mac（macOS 13.5+）双击「启动席间.command」，浏览器打开 http://127.0.0.1:5181/ 。端口与旧版隔离。保留终端，停止时按 Ctrl+C。未做 Apple 公证。源码不带二进制，验收包包含 Node 24.13.0 和裁图用 FFmpeg 7.1.3。

默认双击以离线模拟（`replay`）启动；接松果 CAM 实机时在终端运行 `SHIFT_MODE=live zsh ./启动席间.command`（见下方「实机模式」）。

## 三个核对点

1. 默认「画面核验」对照原图、标框、模型实际收到的 JPEG、模型观察、近期席位、订单摘要、Agent 建议和端侧结果。点图放大，展开「原始响应」可查提示词、原始文本、请求 SHA、发图 SHA、模型和耗时。离线打开采用已保存的真实 API 响应，不产生调用费用。新请求失败不会回填另一帧。
2. 点「接待与出菜」。视频 V2 第 120 帧固定为 4.000 秒。未绑定席位与订单的原始样本应等待。下方四行是独立的模拟上下文实验。保持画面和订单不变，只改接待记录，云端建议从接待变为等待；保持席位不变，只改三道菜是否上齐，建议从催菜变为观察。点「离席与核款」，V1 第 75 帧固定为 2.500 秒，查看云端错误建议核实已付款订单、端侧拦截的例子。模拟时间只用于实验，绝非视频里发生了二十分钟的接待过程。
3. 点「T05 · 桌面」看独立渲染图。初检图主问判无残留，复核在同一输入看到三个盘、两个杯和食物，端侧转人工。清台后图为零盘零杯。两张独立图不证明同桌已在规定时间内完成收台。

## 正式值班台

默认是独立模拟订单账本。前厅生成图仅供定位，点本桌样本可查未绑定历史推理。密钥配置后，点「结合本桌复评」明确发起一次模拟关联，读取当前 SQLite 桌次、状态变化时间、接待、待办、待上/已上、催菜、付款核验与前厅对应选区的已保存观察。只传去标识化摘要，不发菜名、订单号、身份或顾客图像。45 秒内业务更新会让旧判断失效并按新状态复评；这是静态样本与变化账本的测试，不是实时门店采集。未关联订单为 null；点「核实未点单」后才为 none。语音和业务提醒按已登记的计时事项工作，不向外部派单。

模型决策不能直接关单、自动扣款或翻台。没有本桌次新帧时，登记离席会保留人工核对，不能拿前厅历史图代替验收。原有测试夹具仅供回归，不在默认模式启用。默认模拟运行不将真实影像接入云端；实机联调脚本的云端视觉仅在显式配置密钥时发送当前裁剪帧。模拟订单可在复盘页导出，数据库和临时响应位于 shift/data，不随包分发。

## 实测与复验

- 两段万相生成视频均约 5 秒。使用 FFmpeg 按从 0 起的解码帧号抽取 9 张 PNG，按 ffprobe 的 PTS 与 time_base 查时间，结合 T05 四张渲染图、前厅八个桌区，得到 21 个不同输入。时间线仅取同视频过去的帧。未达到连续稳定时长即显示未稳定，短片不能证明满足 180 秒复查门槛。
- ModelBest MiniCPM-V-4.7-35B-A3B 直接调用，21 次描述和 4 次同图计数。MiniCPM5-15B-A2.5B 只接收可见事实及状态摘要，保存 21 条素材判断和 7 条对照决策。数量为固化成功记录，不含开发试错及界面复评。真实接口不保证正确；图片哈希证明请求与展示用图一致，不证明模型理解无误。
- 服务端可从环境变量 MODELBEST_API_KEY 读取鉴权信息，浏览器不会收到密钥。「重新识别」只允许已登记生成素材，发送该帧裁剪图；摘要单独发给决策模型。重新识别不改写验收基线，实时结果当前页可看。无密钥时不发云请求。
- 源码复验使用 Node 24+、npm、Chrome、完整 FFmpeg 和 ffprobe。进入 shift，运行 npm ci、npm run build、npm test、node --test ../edge-runtime/test.mjs ../edge-runtime/*.test.mjs、node verify-review.mjs。保持服务运行时用 node review-qa.mjs 验证浏览器实际加载的字节与像素框。node qa.mjs 在独立内存/临时库中测试业务流程，固定测试事实仅用于测试。随包精简 FFmpeg 只支持生成图片的裁剪，离线查看无需重新解码。

## 松果 CAM 适配边界

端侧 Host 用 store.context 定时器调 camera.fresh，向适配器请求桌号、桌次、选区、版本、上一帧时刻。适配器须提供新帧序号、拍摄时间、裁剪 JPEG 和摘要。默认离线模拟仅接纳前厅生成样本对应的精确裁剪及哈希；实机适配器经 authorize 按设备、桌号白名单、帧哈希、相机已释放和忙碌标记已清除逐帧授权，不依赖历史样本哈希。screen.inspect 读当前建议，screen.confirm 核对版本、桌次和权限，接受接待、催菜、回座、人工核对、复拍请求等，禁止直接关单。端侧单路串行、每桌至少间隔五秒取帧、全局三秒限频、相同摘要未到期不重复调用；超时、重复、乱序、业务更新前的迟到判断不得覆盖新状态。SQLite 只保留复查游标和结构化记录，断线退避最长五分钟，重启后要求新采集。没有设备适配器时不会伪造重连画面。

MaixCAM2 已接入实板（2026-12-21 盘点：hostname maixcam2-943c，镜像 maixcam2-2026-11-20-maixpy-v4.12.6，MaixPy 4.12.6，Python 3.13.2；板端无 Node/ffprobe，有 python3/ffmpeg/curl；屏幕 640×480）。实机采集走板端原生 MaixPy 单帧：`shift/device/maixcam2.mjs` 经 SSH 在 `/tmp/xijian-maixcam2/capture.py` 运行 `shift/device/maixcam2_capture.py`，按手册以 O_EXCL 创建 `/maixapp/modelbest/run/busy`（只删自己 PID 的标记，已有标记则拒绝且不删），相机等待 AE 稳定后抓帧、to_jpeg、close，再于 finally 确认释放并删除标记；校验板上 sha256 与返回 JPEG 一致后交给 Mac 侧 FFmpeg 裁剪。未改动 `/maixapp/modelbest` 预装目录，未调用预装应用。真实帧只有环境变量 `MODELBEST_API_KEY` 存在时才发往 MAP 视觉接口；无密钥时不发图，`station` 按设计落 offline，不伪造结果。复验：`node shift/device/maixcam2-e2e.mjs --table T03`（可加 `--reopen` 复测 close 后重开，`--local-vlm` 在板端跑 SmolVLM-256M 仅作英文能力证据），单测 `node --test shift/device/maixcam2.test.mjs`。

### 实机模式（主服务接入 MaixCAM2）

主服务和界面已接入实机模式，默认仍是离线模拟 `replay`，不改变历史测试与模拟演示。实机模式入口：

```sh
cd shift
source ~/.config/xijian/env.sh   # 仅当前终端；含 MODELBEST_API_KEY，不入库、不打印
SHIFT_MODE=live node server.mjs  # 默认 http://127.0.0.1:5167/
# 或在仓库根目录：SHIFT_MODE=live zsh ./启动席间.command  # 默认 http://127.0.0.1:5181/
```

`SHIFT_MODE=live` 时，`shift/server.mjs` 用 `shift/device/live-service.mjs` 包装 `createMaixcam2Adapter`：`host.capture/authorize/vision/decide` 全部接真实板子与真实云端（视觉 `MiniCPM-V-4.7-35B-A3B`，决策 `MiniCPM5-15B-A2.5B` 经既有 consult），桌区选区取自 `hall-T01..T08` 样本并自动写入 calibrate。`GET /api` 的 `camera` 返回板子地址、是否配了 Key、每桌最近帧摘要/时间/裁剪框/温度/视觉观察，不返回密钥或 JPEG 字节；`GET /live/frame/T0x` 只在同一来源下返回最近一帧裁剪图。`POST /live/refresh/T0x`（同源 + JSON）触发「立即取帧 / 复评」，仍受 station 3 秒防抖与单路串行限制，失败或板子 busy 时落 offline/退避，不伪造结果。安全边界不变：服务仅监听 `127.0.0.1`；无 Key 时视觉不发图（fail-closed）；只发送授权选区裁剪图；原始帧与报告只写入已忽略的 `shift/data/`；不打印、不持久化密钥。板端 launcher/预装应用可能占用媒体池导致首次 `vi init failed`，采集脚本在首次失败后会尽力 `pool_reset` 并重试一次，仍失败才上报；未调用或修改任何预装应用。

界面：打开 `http://127.0.0.1:5181/`（或 5167）→「值班台」→ 选 T01–T08（默认 T03）→ 右侧「本桌 Agent」显示实机帧图、时间、MaixCAM2、温度、视觉模型与证据、云端决策及端侧 protect 后的建议（如「人工核对 / 30 秒后建议复查」），顶部显示「实机 CAM」，可点「立即取帧 / 复评」；不点时也会按 station 复查间隔自动再次取帧并刷新建议。离线只用默认 `SHIFT_MODE=replay` 启动即可。

实机验收入口：`cd shift && source ~/.config/xijian/env.sh && node device/live-verify.mjs --table T03`（默认端口 5183）。脚本启动 live 主服务，触发一次真实取帧→授权→裁剪→视觉→决策→protect→ready，校验 `/live/frame/T03` 与 state 摘要一致，用本机 Chrome 打开界面检查帧图、建议、限频提示、1440/390/320 无横向溢出、约 35 秒内自动第二轮取帧到 ready，并把报告、裁剪图与截图写入 `shift/data/maixcam2-live/<时间戳>/`（仅本机）。单测：`cd shift && node --test device/maixcam2.test.mjs device/live-service.test.mjs`。

实机验证（2026-12-21 晚，T03，会话内真实跑通）：`live-verify` 全部断言通过；视觉模型返回真实结构化观察（画面非餐桌 → `clear:false, occupied:null, dirty:null`），决策模型返回 `wait`（无在座人员且订单为空），端侧 protect 收敛为「人工核对 / 30 秒后建议复查 / 视觉证据不足，不变更桌况 / 云端建议「等待」· 端侧已拦截」，`dispatch:false`；浏览器显示「实机 CAM」、帧图、时间与结论；`/api` 自动轮询 34.5 秒内 seq 前进并重新 ready；重复点击返回「取帧过快，稍后再试」。验证帧仅含桌面/床铺等无顾客场景。自 2026-12-22 起允许本地人脸识别与本地人脸库（用于回头客/二次到访），本任务未启用该能力；仍不打印/不提交密钥、不把身份数据外发。受限项见下方边界说明。

### 端侧 YOLO 粗筛与视觉门

实机取帧增加两路端侧证据，均在本地完成，不改变现有取帧主链路：

- 板端检测：`shift/device/maixcam2_detect.py` 复用 `maixcam2_capture.py` 的 busy 约定（O_EXCL 申请 `/maixapp/modelbest/run/busy`、只删自己 PID、finally 释放、相机 close），在相机仍打开时对稳定帧做 YOLO 检测，再交付同一帧 JPEG；`shift/device/maixcam2_detect.mjs` 经 SSH 安装/调用并校验 `sha256`、`camera_closed`、`busy_released`、`busy_exists_after`。支持 `yolo11n`（默认）与 `yolo26n`、可选 `--roi x0,y0,x1,y1` 标记是否落在桌区；输出 `objects`（label/class_id/score/x/y/w/h/roi/seen）、`detect_ms`、`scanned`、`frames`、`settle_s` 等字段。
- 视觉门：`shift/phase1/agent/visual-gate.mjs` 参考 Miloco `visual_gate.py`，下采样到 448×448 灰度，以 `absdiff > 25` 的像素占比为变化分数，默认阈值 `0.005`；每台设备记录上一窗末次被检帧 `prev_frame` 计算跨窗变化，首窗（冷启动）强制 `changed=true` 建立基准；`busy`/`closed=false` 时丢弃基准。`live-service.mjs` 用 `decodeGray` 从 JPEG 提取灰度后调用门。
- 接线与 protect：`live-service.mjs` 在 `capture` 后把检测摘要写入 `frame.detect`、门结果写入 `frame.gate`，并存入 `/api` 的 `camera.tables.t0x.detect/gate`；`station.mjs` 通过 `attachEvidence` 把它们挂到 `facts.yolo/facts.gate`，仅在证据存在时生效，原有模拟/回放 facts 结构不变。`agent.mjs` 的 protect 增加三条保守规则：端侧看到人但云端未确认在座 → 人工核对；端侧无人且无餐具但云端判断有残留 → 人工核对；视觉门未见变化而云端建议复查 → 人工核对（均 `dispatch:false`）。`server.mjs` 在 `SHIFT_MODE=live` 时注入 `detectRun: detectMaixcam2`；任一证据失败不阻断主取帧，无 `MODELBEST_API_KEY` 仍 fail-closed。
- 餐具口径：YOLO 的 `bowl / cup / fork / knife / spoon / wine glass` 计为餐具，`bottle` 视为固定调味瓶不计入，避免常驻瓶导致误判“有餐具”。
- 测试：`cd shift && npm test && npm run test:phase1 && node --test ../edge-runtime/test.mjs`；专项 `node --test device/maixcam2.test.mjs device/live-service.test.mjs phase1/agent/visual-gate.test.mjs`。2026-12-22 实板复测：`maixcam2_detect.mjs --detector yolo11n` 单帧 `detect_ms 237.71`、`camera_closed true`、`busy_released true`、`busy_exists_after false`、JPEG 66825 字节（空场景 0 框）；另一帧 `detect_ms 30.64`、`bench 0.1275`；两帧灰度门 `crossMax 0.2187`。
- 可选后续（未启用）：按 2026-12-22 策略，可在本地保存人脸 embedding 到本地人脸库，用余弦相似度判断二次到访/回头客并提示店长个性化接待；embedding 与人脸图不出本机，仍只给店长建议，不自动派单/关单/扣款。

旧版参考 https://openbmb.cn/docs/hardware/pineacam/introduction 和 https://openbmb.cn/docs/community/minicpm-spark-program-hardware 。实板已验证 640×480 取帧、busy 占用/释放/冲突拒绝、close 后重开、按登记选区裁剪并走 authorize 进入 station.camera，以及无密钥时 fail-closed。配置个人 MODELBEST_API_KEY 后，同一条 e2e 已跑通真实云端闭环（MiniCPM-V-4.7-35B-A3B 视觉 + MiniCPM5-15B-A2.5B 决策，station 到达 ready，端侧按证据收敛、不自动派单）。仍待独立验证：O5/预装应用同时占用时的互斥与异常释放、自动上传与遥测审计、权限撤销、帧龄和时钟回拨、持续功耗与温升、网络恢复、MAP 授权、板端原生裁剪（当前裁剪在 Mac 侧 FFmpeg）及真实门店同桌全流程试点。
