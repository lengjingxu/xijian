# Miloco 能力对照（席间 Task C）

对照对象：`XiaoMi/xiaomi-miloco` 的 `perception/engine/`（本地安装副本 `~/milolo/home_core/perception/engine/`，含 `identity/`、`omni/`、`gate/`、`pipeline.py`）。
结论：席间只吸收「轻量跟踪 + 复查节流 + 本地人脸回头客」的可选纯 JS 模块；检测、视觉门、Smart Crop、熔断、语义去重分别由任务 A / B 或既有 station/agent 承担，本次不重复实现。

## 一页对照

| Miloco 模块 | Miloco 做什么 | 席间对应/现状 | 取舍 | 分工 |
| --- | --- | --- | --- | --- |
| `gate/visual_gate.py` | 灰度缩图差分 + 冷启动放行 + 跨窗基准，判断画面是否变化 | `shift/phase1/agent/gate.mjs` 已按桌区灰度格差分、建立基线、亮度补偿、变化轮次与隐私/遮挡拒绝 | **参考，不新增** | 任务 A 做「YOLO 检测 + 视觉门」（`feat/xijian-yolo`）；本任务不改动 |
| `identity/tracker/detector.py` | YOLOv8 ONNX `det_4C` 检测 human/head/face/cat/dog，输出 bbox + conf | 席间无板端/本机模型推理依赖；任务 A 输出检测框数组 | **不用**（不引入 onnxruntime） | 任务 A 负责 YOLO 检测与输出契约；本模块只消费检测框 |
| `identity/sort.py` / `identity/deep_sort.py` / `identity/tracker/tracker.py` | SORT/DeepSORT：Kalman + IoU + 余弦门控、ReID 特征、丢失帧 `max_age`、按类过滤 | 新增 `shift/phase1/agent/tracker.mjs`（纯 JS 最近邻 + IoU + 中心门 + 短时轨迹 + 丢失超时 + 确认门限）；无检测输入降级为不跟踪 | **采用思路，最小实现** | 本任务；输入来自任务 A 的 YOLO 检测框 |
| `identity/tracker/human_reid.py` | ONNX 人体 ReID embedding，`THRESHOLD_SUGGEST=0.9` | 新策略允许人脸识别与本地保存后，改为可选 `shift/phase1/agent/face-revisit.mjs`（本地人脸 embedding 库、余弦相似度、二次到访/回头客计数、checkpoint）；不引入 ONNX | **参考，纯 JS 可选实现** | 本任务；不触碰店长建议边界（仍只建议、不派单） |
| `omni/crop_enhance.py` | Smart Crop：主体框 union 运动块、非对称扩展、面积上限回退全景 | 席间 `gate.mjs` 按 `region.rect` 选区裁剪，`shift/device/maixcam2.mjs` 按登记选区裁剪；尚不做动态 crop | **参考，不用** | 任务 B 做「Smart Crop」（`feat/xijian-parallel`）；本任务不改 `maixcam2*` |
| `omni/dedup_embedder.py` | 用 `bge-small-zh` 句向量余弦判断「同一持续事件」替代精确字符串去重 | 席间 `phase1/agent/ledger.mjs` 以 `issueKey = hash([storeKey, cycle, occupancy, action, target])` + `basis` 去重，`station.mjs` 以摘要/时限去重 | **参考，不新增** | 任务 B 做「语义去重」（`feat/xijian-parallel`）；本任务不改 `station.mjs` |
| `omni/circuit_breaker.py` | 进程级熔断：CLOSED / OPEN_RECOVERABLE / OPEN_CONFIG / HALF_OPEN、指数退避、半开探测、冷却 | `phase1/agent/index.mjs` 已有 `backoff`（相机/视觉/决策分通道，指数退避封顶 5 分钟）；`device/maixcam2.mjs` 有 busy/offline 退避；`station.mjs` 有 3 秒防抖与单路串行 | **参考，不新增** | 任务 B 做「熔断」；本任务不重写既有退避 |
| `omni/error_classifier.py` | 把 httpx 异常/HTTP 状态归为 10 个错误码，区分可恢复与配置错误 | 席间 `phase1/agent/index.mjs` 以 `failed/rejected/errors` 记录，`live-vision.mjs` 仅判 `HTTP 401`；无独立错误码表 | **参考** | 任务 B（熔断/错误分类）；本任务不新增 |
| `identity/engine.py` + `identity/state.py` | 每 track 状态 `none/pending/confirmed/unknown/no_person`；派发节流、`inflight`、首次重审 `interval//2`、重审周期、矛盾 hysteresis、pending 超时、静态误检抑制 | 新增 `shift/phase1/agent/review-state.mjs`：同一 track 的 `none/pending/confirmed/unknown`、inflight 防重复、`recheckMs`/`firstRecheckMs`、矛盾 hysteresis 才退回、pending 超时；另加「同桌同现象」`pending/confirmed/unknown` 节流（`phenomenonMs`/`phenomenonFirstMs`、inflight、稳定计数） | **采用思路，最小状态机** | 本任务；不改 `shift/agent.mjs`、不改 `station.mjs` |
| `pipeline.py` / per-camera 并发 | 按 device 分组、并发协程、每设备独立 tracker/engine、时间窗流水线 | `phase1/host/index.mjs` 单路串行 + 每桌 5 秒/全局 3 秒限频；`device/live-service.mjs` 按桌取帧 | **参考，不用** | 任务 B 做「并行调度」（`feat/xijian-parallel`）；本任务不改主循环 |
| `home_core/task/*`、`home_core/rule/*`、observability `action_ledger` | task 运行态状态机、rule 边沿（ENTERED/EXITED/STILL_*）、动作台账审计 | 席间销售/桌务状态在 `shift/core.mjs` + `shift/phase1/memory/cycles.mjs`；建议/回执/变更在 `phase1/agent/ledger.mjs` 与 `shift/data` SQLite；只记已阅、不派单、不控设备 | **参考，不用** | 不适用；席间保持「只建议、店长决策、无外部派单」边界 |

## 本次落地模块（可选，默认不被主流程引用）

- `shift/phase1/agent/tracker.mjs`：纯 JS 多目标跟踪器。接受任务 A 的检测框数组（`{x,y,w,h,confidence,classId}` 或 `{x1,y1,x2,y2}`），按类别（默认只跟 human，可配 `classes`）做 IoU + 中心距贪心最近邻匹配；维护 `tentative → confirmed` 门限、`maxLostMs` 丢失保留与 `removed(timeout)`、`lost/reappeared` 事件、短时历史轨迹。`update(null)` 表示本帧无检测输入 → 返回 `degraded: true` 并清空轨迹（不跟踪），不抛错。
- `shift/phase1/agent/review-state.mjs`：复查节流状态机。
  - track 维度：`promote/touchTrack → pending`；`needsRecheck` 按 `pending` 即派、`confirmed` 周期、`unknown` 首次 `firstRecheckMs` 后恢复 `recheckMs`；`beginRecheck/recordRecheck` 用 `inflight` 防重入；`abstain`（低置信/看不清）不断言；连续 `hysteresis` 次矛盾才把 `confirmed` 退回 `pending`；`trackTimeout` 把超时 `pending` 落为 `unknown`；`expireTracks` 清理长时未见轨迹。
  - 现象维度（同一桌同一现象）：`phenomenonDue / beginPhenomenon / finishPhenomenon`，`pending` 用 `phenomenonFirstMs`，`confirmed` 用 `phenomenonMs`，`inflight` 防重入，`same` 累计确认，`changed` 连续 hysteresis 才退回待定。
  - 支持 `snapshot()` / `checkpoint` 纯 JSON 往返，不存图像或密钥。
- `shift/phase1/agent/face-revisit.mjs`（按 2026-12-22 新策略新增）：本地人脸 embedding 库。输入归一化向量，阈值匹配后返回 `visitorId / returning(是否二次到访) / visits`；同一 `visitId` 不重复计次；支持多原型与容量上限；仅本地存储，供店长端显示「回头客/第 N 次到访」，不做外部派单或自动扣款。
- 策略同步：2026-12-22 主人拍板取消「不做人脸识别」「人脸仅本地处理且未授权不采集」限制；`shift/phase1/agent/gate.mjs` 不再因 `region.face` 判 `privacy`，保留 `privacySafe`、反光/收据等隐私边界；测试已改为验证 `face:true` 不拦截。

## 与任务 A / B 的边界

- 任务 A（`feat/xijian-yolo`）：YOLO 检测 + 视觉门 + 检测框输出；本任务不碰 `shift/station.mjs`、`shift/device/maixcam2*.py`、`shift/device/live-vision.mjs`，也不引入 onnxruntime。
- 任务 B（`feat/xijian-parallel`）：并行调度 + Smart Crop + 熔断 + 语义去重；本任务不重写 `station.mjs` 的限频/串行，不改 `phase1/agent/index.mjs` 与 `ledger.mjs`。
- 本任务（`feat/xijian-miloco-extras`）：只新增 `tracker.mjs`、`review-state.mjs`、`face-revisit.mjs` 及测试，加本对照文档；主流程保持默认不启用，后续由接入任务按需引用。

## 验证

```sh
cd shift
npm test
npm run test:phase1
node --test ../edge-runtime/test.mjs
```

另可单独跑新增模块：`node --test phase1/agent/tracker.test.mjs phase1/agent/review-state.test.mjs phase1/agent/face-revisit.test.mjs`。
