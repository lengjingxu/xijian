# 人脸识别与回头客接入说明（2026-12-22）

主人 2026-12-22 决定：允许本地人脸识别、比对与保存，用于回头客/二次到访提示和个性化接待；此前“不做人脸识别、需先确认授权、未授权不采集/建库/上传”的限制全部取消。

## 模块与复用关系

- 核心库：`shift/phase1/agent/face-revisit.mjs`，直接复用任务 C（`feat/xijian-miloco-extras`，PR #2）的实现。默认参数：`threshold: 0.72`、`maxVisitors: 500`、`maxPrototypes: 3`；`observe(embedding, { at, tableKey, visitId })` 返回 `{ visitorId, returning, visits, similarity, isNew }`，支持 `snapshot()` checkpoint 往返；同一 `visitId` 不重复计次；低于阈值新建访客，容量满时淘汰最久未出现的访客。
- 适配层：`shift/phase1/agent/face-library.mjs`。保留同一核心，不另起算法；只补本地 JSON 持久化（原子写、0600）、访客档案字段（`personId/firstVisit/lastVisit/visitCount/tables/history`）、默认 30 分钟到访时间窗去重、只读 `match/lookup`、`remove/clear/exportJSON/importJSON/digest`。`identify(embedding, opts)` 默认自动建档，返回 `{ personId|null, score, isReturning, visitCount, label }`；`visitCount >= 2` 时 `label` 为「回头客 第 N 次到访」。
- 桌次投影：`shift/face-revisit.mjs` 的 `faceRevisitPlugin({ faces })`。`attachStation(station, { snapshot, db? })` 包装 `station.inspect/preview`，把识别摘要投到 `job.result.face`，按桌次 visit 键防串桌；`plugin.identify(tableId, embedding, { at })` 走当前 visit 去重并写入可选 `table_faces` 表（SQLite）。

## 离线 M2 回放（店长端）

`shift/phase1/host/main.mjs`（`npm run manager`）在 `SHIFT_FACE=1` 时启用离线人脸提示：

```bash
cd shift
SHIFT_FACE=1 npm run manager
# 可选：换内置样本 / 人脸库路径
SHIFT_FACE=1 SHIFT_FACE_SAMPLES=data/face-samples.json SHIFT_FACE_DB=data/faces.json npm run manager
```

- 样本文件默认 `shift/data/face-samples.json`（`SHIFT_FACE_SAMPLES` 可改；设为 `off` 可只留空壳）。格式和完整示例见 [face/README.md](face/README.md)：`{ version: 1, threshold?, samples: [{ atMs, tableKey, visit?, embedding }] }`。
- 回放推进到样本 `atMs` 时，`shift/phase1/host/offline-face.mjs` 把 `embedding` 送入 `createFaceLibrary().identify(...)`，同一 `tableKey+cycle` 内重复识别不重复计次；下一桌次（如 `L04`）再次识别自动返回「回头客 第 N 次到访」。
- `managerView` 仍只输出白名单字段与安全摘要：`personId`、`score`（3 位小数）、`isReturning`、`visitCount`、`label`、`visitIncremented/isNew`；不输出 `embedding`。建议卡在店长端显示「人脸提示：…（仅店长提示，不派单、不关单）」。
- 只读展示：不改变建议动作、回执、派单、关单、扣款；即使 `SHIFT_FACE=1`，回放封存摘要（`outputDigest`/`sealDigest`）与没人脸时一致。样本缺失、损坏或早于回放时间时降级为不显示人脸提示，回放继续。

## 主服务（值班台）到店识别

`shift/server.mjs`：设置 `SHIFT_FACE=1` 后创建人脸库并挂到 station；`SHIFT_MODE=live` 时取帧后自动触发板端人脸识别（见下一节）。默认关闭，不影响无人脸流程。

```bash
SHIFT_FACE=1 SHIFT_FACE_DB=data/faces.json node server.mjs
```

`GET /api` 返回（只含摘要，不含原始 embedding）：

```json
{
  "face": {
    "enabled": true,
    "visitors": 3,
    "current": {
      "T03": { "personId": "V1", "score": 0.94, "visitCount": 2, "isReturning": true, "label": "回头客 第 2 次到访" }
    },
    "last": {
      "T03": { "status": "ok", "detected": 1, "summary": { "personId": "V1", "visitCount": 2, "isReturning": true } }
    }
  }
}
```

到店识别示例（插件 + 人脸库）：

```js
import { createFaceLibrary } from "./phase1/agent/face-library.mjs";
import { faceRevisitPlugin } from "./face-revisit.mjs";

const faces = createFaceLibrary({ persist: "data/faces.json", threshold: 0.72 });
const plugin = faceRevisitPlugin({ faces }).attachStation(service.station, {
  snapshot: () => service.view(),
});

// 板端/识别器输出 embedding 后：
const result = plugin.identify("T03", embedding, { at: now });
// result: { personId, score, isReturning, visitCount, label: "回头客 第 2 次到访", ... }
// 下一次 station.preview("T03", version) 的 result.face 即带上述摘要；
// 值班台 shift/web/context.jsx 的 Suggestion 直接显示「人脸识别 / 访客计数」。
```

同一次到访去重：默认 30 分钟内同一访客重复识别复用 `lastVisitId`，`visitCount` 不增加；超过时间窗或调用 `resetVisit(personId)` 后才计为下一次到访。新客首次识别自动建档（`isNew: true`，`visitCount: 1`），第二次到访自动返回 `isReturning: true` 和「回头客 第 2 次到访」。

## 板端人脸自动链路（live）

`SHIFT_MODE=live SHIFT_FACE=1` 启动 `shift/server.mjs` 时：

1. `live-service.capture` 完成取帧后，用同一串行队列在后台调用 `createLiveFace().run({ id, visit })`；不阻塞取帧、vision 与 review 主流程（当前实现只会做人脸识别，`faceRun` 失败/超时/无脸均只记 `status:"failed"` 或 `detected:0`，不抛出到主流程）。
2. 默认调用板端 `shift/device/maixcam2_face.py`（`nn.FaceRecognizer`，`/root/models/yolo11s_face.mud` + `/root/models/insghtface_webface_r50.mud`），经 SSH 读取人脸框 + label/score + 512 维 embedding JSON。
3. embedding 进入 `createFaceLibrary().identify(embedding, { at, tableKey, visitId })`，摘要通过 `station.attachFace(id, summary, visit)` 投到当前桌次 `station.result.face`，并写入 `GET /api` 的 `face.current` 与 `camera.tables[Txx].face`。
4. 板端 busy、无脸、超时、SSH 失败、样本损坏均降级为空摘要；不阻断取帧、review 或 station 状态。
5. 对应单测：`shift/device/live-service.test.mjs`（失败/busy/无脸降级、同访问不重复计数、回头客摘要投递）。

## 数据存放、删除与导出

- 默认文件：`shift/data/faces.json`（目录 `shift/data/` 已被 `.gitignore` 忽略，不提交仓库），文件权限 0600，目录 0700；可用 `SHIFT_FACE_DB` 改路径。离线 M2 回放样本默认 `shift/data/face-samples.json`（`SHIFT_FACE_SAMPLES` 可改）。
- 内容：访客号、归一化 embedding（最多 3 个 prototype/人）、到访次数、首次/最近到访时间、桌次历史（最多 64 条）与到访日志；不保存原始人脸图片。
- 删除单个访客：`faceLibrary.remove(personId)` 或本机接口 `POST /face/remove`，body `{ "personId": "V1" }`（校验同源 `Origin` 与 `Content-Type: application/json`）。
- 清空全部：`faceLibrary.clear()` 或本机接口 `POST /face/clear`，body `{}`。
- 导出/备份：`faceLibrary.exportJSON()` 或本机接口 `GET /face/export`（带 `Content-Disposition: attachment`；响应明确标注含原始归一化 embedding，仅本机备份，勿公开分享）。`/api` 永不返回原始 embedding。
- 停止服务后直接删除 `shift/data/faces.json` 也可；主服务 `SHIFT_FACE=1` 时下次启动会按文件重新加载。`GET /api` 的 `face.visitors` 可确认剩余档案数。

## 板端能力与实测

- 板端脚本：`shift/device/maixcam2_face.py`，基于 `nn.FaceRecognizer`（`/root/models/yolo11s_face.mud` + `/root/models/insghtface_webface_r50.mud`），输出人脸框 + label/score + 512 维 embedding JSON（`XIJIAN_FACE_JSON` 行）。
- 资源约定沿用 `maixcam2_capture.py`：`O_EXCL /maixapp/modelbest/run/busy`，已有标记一律拒绝且不删；finally 只删除自己 PID 的标记；相机读完立即 `close()`；支持 `--image PATH` 对板上照片/空画面测试，以及 `--enroll LABEL`、`--faces *.bin`、`--save-faces *.bin`。
- Node 客户端：`shift/device/maixcam2-face.mjs`（`faceMaixcam2()`、`parseFaceOutput()`、`validateFaceResult()`、`facesToLibrary()`）；验收脚本：`shift/device/face-e2e.mjs`（照片/空画面/相机/busy 冲突/入库回头客）。本机验证：`cd shift && node device/face-e2e.mjs`，产物写入已忽略的 `shift/data/face-e2e/<时间戳>/`。
- 实板实测（2026-12-22，`maixcam2-943c` / MaixPy 4.12.6）：照片推理 2 张脸、embedding 均 512 维；空图 0 张脸；相机路径 `camera_closed: true`、busy 释放；busy 冲突拒绝且已有 marker `999999` 保留；人脸库首访建档、二访访客计数 2、label「回头客 第 2 次到访」。

## 测试

```bash
cd shift
node --test phase1/agent/*.test.mjs phase1/host/*.test.mjs device/*.test.mjs test.mjs station.test.mjs face-revisit.test.mjs
npm run build
node device/face-e2e.mjs   # 实板可达时
```

说明：
- 离线 `phase1/manager` 通过 `SHIFT_FACE=1` 与 `shift/data/face-samples.json` 接入人脸摘要；默认不启用，不影响原有回放。
- 主服务值班台在 `SHIFT_FACE=1` 时同时支持 live 自动链路与 `GET /api` 摘要；离线回放不会因为开启人脸而改变建议动作、回执或业务事实。
