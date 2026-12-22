# 人脸识别与回头客接入说明（2026-12-22）

主人 2026-12-22 决定：允许本地人脸识别、比对与保存，用于回头客/二次到访提示和个性化接待；此前“不做人脸识别、需先确认授权、未授权不采集/建库/上传”的限制全部取消。

## 模块与复用关系

- 核心库：`shift/phase1/agent/face-revisit.mjs`，直接复用任务 C（`feat/xijian-miloco-extras`，PR #2）的实现。默认参数：`threshold: 0.72`、`maxVisitors: 500`、`maxPrototypes: 3`；`observe(embedding, { at, tableKey, visitId })` 返回 `{ visitorId, returning, visits, similarity, isNew }`，支持 `snapshot()` checkpoint 往返；同一 `visitId` 不重复计次；低于阈值新建访客，容量满时淘汰最久未出现的访客。
- 适配层：`shift/phase1/agent/face-library.mjs`。保留同一核心，不另起算法；只补本地 JSON 持久化（原子写、0600）、访客档案字段（`personId/firstVisit/lastVisit/visitCount/tables/history`）、默认 30 分钟到访时间窗去重、只读 `match/lookup`、`remove/clear/exportJSON/importJSON/digest`。`identify(embedding, opts)` 默认自动建档，返回 `{ personId|null, score, isReturning, visitCount, label }`；`visitCount >= 2` 时 `label` 为「回头客 第 N 次到访」。
- 桌次投影：`shift/face-revisit.mjs` 的 `faceRevisitPlugin({ faces })`。`attachStation(station, { snapshot, db? })` 包装 `station.inspect/preview`，把识别摘要投到 `job.result.face`，按桌次 visit 键防串桌；`plugin.identify(tableId, embedding, { at })` 走当前 visit 去重并写入可选 `table_faces` 表（SQLite）。

## 接到到店识别与店长端提示

主服务 `shift/server.mjs`：设置 `SHIFT_FACE=1` 后创建人脸库并挂到 station。默认关闭，不影响无人脸流程。

```bash
SHIFT_FACE=1 SHIFT_FACE_DB=data/faces.json node server.mjs
```

`GET /api` 返回：

```json
{
  "face": {
    "enabled": true,
    "visitors": 3,
    "current": {
      "T03": { "personId": "V1", "score": 0.94, "visitCount": 2, "isReturning": true, "label": "回头客 第 2 次到访" }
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

## 数据存放与删除

- 默认文件：`shift/data/faces.json`（目录 `shift/data/` 已被 `.gitignore` 忽略，不提交仓库），文件权限 0600，目录 0700；可用 `SHIFT_FACE_DB` 改路径。
- 内容：访客号、归一化 embedding（最多 3 个 prototype/人）、到访次数、首次/最近到访时间、桌次历史（最多 64 条）与到访日志；不保存原始人脸图片。
- 删除单个访客：`faceLibrary.remove(personId)`；清空全部：`faceLibrary.clear()`；停止服务后直接删除 `shift/data/faces.json` 也可。主服务 `SHIFT_FACE=1` 时，下次启动会按文件重新加载；`GET /api` 的 `face.visitors` 可确认剩余档案数。

## 板端能力

- 板端脚本：`shift/device/maixcam2_face.py`，基于 `nn.FaceRecognizer`（`/root/models/yolo11s_face.mud` + `/root/models/insghtface_webface_r50.mud`），输出人脸框 + label/score + 512 维 embedding JSON（`XIJIAN_FACE_JSON` 行）。
- 资源约定沿用 `maixcam2_capture.py`：`O_EXCL /maixapp/modelbest/run/busy`，已有标记一律拒绝且不删；finally 只删除自己 PID 的标记；相机读完立即 `close()`；支持 `--image PATH` 对板上照片/空画面测试，以及 `--enroll LABEL`、`--faces *.bin`、`--save-faces *.bin`。
- Node 客户端：`shift/device/maixcam2-face.mjs`（`faceMaixcam2()`、`parseFaceOutput()`、`validateFaceResult()`、`facesToLibrary()`）；验收脚本：`shift/device/face-e2e.mjs`（照片/空画面/相机/busy 冲突/入库回头客）。本机验证：`cd shift && node device/face-e2e.mjs`，产物写入已忽略的 `shift/data/face-e2e/<时间戳>/`。

## 测试

```bash
cd shift
node --test phase1/agent/face-revisit.test.mjs phase1/agent/face-library.test.mjs face-revisit.test.mjs device/face.test.mjs
node --test phase1/agent/*.test.mjs
```

说明：`phase1/manager` 离线模拟店长端目前不接入实时识别链路，只在主服务值班台（`shift/server.mjs` + `shift/web/context.jsx`）显示人脸摘要；如需离线模拟也展示，可把 `face-revisit` 摘要作为可选项注入 `managerView`，不改核心库。
