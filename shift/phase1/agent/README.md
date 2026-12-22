# M2 单店离线建议

仅使用 Node ESM 和合成灰度分格。宿主先在同一时刻合并事实、撤权和改绑，传 M1 当前有效投影，最后处理已阅。原始事件不作为可直接采信的事实。每次运行单独创建实例，clock 与 now 同步，毫秒整数。

宿主注册可信的本地替身，缺失时不请求。首次 tick 只建立区域基线。

```js
import { createAgent } from "./index.mjs";
let now = 0;
const agent = createAgent({
  clock: () => now,
  storeKey: "lunch",
  runId: "sample",
  observe: ({ sample }) => (sample === "s1" ? { visible: true, seated: true, remains: null } : null),
  decide: ({ action, evidence, after }) => ({ action, evidence, after }),
});
const snapshot = { storeKey: "lunch", runId: "sample", tables: {}, cycles: {}, bills: {} };
const frames = [
  {
    device: "D1",
    boot: "b1",
    frameSeq: 1,
    capturedAt: now,
    regionRev: 1,
    live: true,
    regions: [{ tableKey: "T1", cells: Array(20).fill(80), privacySafe: true, sample: "s1" }],
  },
];
await agent.tick({ now, snapshot, events: [], frames });
const { advice, reviews, changes, receipts, counters } = agent.inspect();
```

- 同一设备每拍一帧，regions 是标定后互斥桌区。cells 是 0–255 灰度数组，走道不在数组内，可用 excluded 指定排除格下标。可选 frame.background 为公共背景灰度，frame.moved/globalLight 或 region.occluded/overexposed/overlap 均暂停判定。sample 只放合成样本短编号。禁止传媒体、答案和未来信息。
- 二级视觉门（2026-12-22 起）：`visual-gate.mjs` 参考 Miloco `visual_gate.py`，对每台设备（按 `device#tableKey` 分开保存基准）维护上一窗末次被检帧，448×448 灰度、逐像素 `absdiff > 25` 的占比、默认阈值 `0.005`，首窗强制放行建立基准；宿主可传 `frame.changed / frame.visualScore`，也可让 live 服务把 `frame.gate` 写回。静帧不排 V；`busy` / `closed=false` 丢弃基准。该门是可选信号，未提供时完全沿用一期 gate。
- 人脸策略更新：自 2026-12-22 起允许本地人脸识别、比对与本地人脸库保存，用于回头客/二次到访等个性化接待，因此 `gate.mjs` 不再把 `region.face` 当作隐私阻断；保留其他安全边界：仍只给店长建议、不派单、不直接关单/扣款，无 Key 不发图。
- observe 只收到当前选区的合成句柄及采样标识，返回 visible、seated、remains 三值与可选 conflict。decide 只收到临时证据引用、候选 action、复查间隔 after（秒）及最少枚举和相对时间，回传三字段或等待。两者可异步。动作沿用 welcome、chase、payment、recheck，暂离用 away，离席核实用 departure。只显示宿主固定文案。
- inspect() 和 tick 返回当前 advice、reviews、receipts、changes、counters（V/D 分计）、requests 和设备状态。卡含 adviceId、version、tableKey、cycle、occupancy、bindingRev、action、reason、evidence、expiresAt、dueAt、issueKey。已鉴权宿主调用 ack({managerRef:'m1',role:'manager',storeKey,adviceId,version,cycle,occupancy,bindingRev})。仅记幂等回执。

## 恢复与计量

- tick 支持宿主的 online、authorized、authRev、authUntil、configRev、clockTrusted、screen。授权与时钟由宿主管理，业务投递由 M1 去重，Agent 只读已绑定的投影，用事项、证据和版本消除重复效果。无图经营事件可独立评估，纯计时只触发本地核实。
- 可注入同步 save(checkpoint)，在请求前、步末和回执时写入隔离存储。用 agent.checkpoint() 取纯 JSON，重建传 createAgent({...options,checkpoint})，首次 tick 复核范围和版本。未决发送不补发。检查点不含分格、样本或替身原答。
- rates 可指定每次 V、D 的模拟单价，默认均为零。counters.cost 是按发送边界计算的模拟总额，byTable 分桌。requests 保留原因、阶段、时间、排队时长、帧龄和结果。无自动模型重试。

## 松果 CAM 对接边界

依据 TheNight-Watch/pineacam-docs 的 5b67be6f38e606c253e3eb0c7772053de76e658e 版 AGENTS、README 与 docs/01–04。以下是手册约定与席间对接要求；MaixCAM2 实板原生取帧与授权入口已按仓库 `shift/device` 实施并实机联调（2026-12-21），默认离线模拟不变。主服务已提供 `SHIFT_MODE=live`：`shift/device/live-service.mjs` 用真实板端取帧、选区裁剪和 authorize 驱动 `shift/station.mjs`，`decide` 仍走 M2 既有 consult/实时云端决策，端侧 protect 后才在界面「本桌 Agent」显示建议；默认 `replay` 与离线模拟完全保留。实机验收用 `cd shift && node device/live-verify.mjs --table T03`，单测 `node --test device/live-service.test.mjs device/maixcam2.test.mjs`。

- 摄像头同一时刻仅一个程序持有。实板采集适配器在异常路径也完成 close() 并释放自己 PID 的 busy 标记，确认释放后才能交付选区并请求模型；已有 busy 标记时拒绝并不删除。相机或模型会话期间按手册维护 `/maixapp/modelbest/run/busy`，不抢占 O5 或预装应用。离线帧默认为已释放的合成值，busy 或 closed=false 模拟占用，缺帧传空数组。实机帧经 authorize 按桌号白名单、帧哈希、相机已释放和 busy 已清除逐帧授权，不依赖历史样本哈希。不可见时不推断离席、清台，恢复重新首采并复核授权和占桌段。业务时钟独立，静止到期仅留待核。
- O5 视频会话每秒一个 Unit，每个 Unit 恰好一帧，不作常态巡查。六项 Skill 均由席间内部执行。演练无需 O5、设备绑定、账号、密钥、网络或板端模型。未改动原云接口，后续可用模型须另核授权与实际清单。
- 仅预留经私有店长鉴权的本地 HTTP JSON POST 或 Streamable HTTP MCP 脱敏查询。将来仅显式允许 query_advice，MCP 的 tools 禁止省略，后台委派和工具的 background 均关闭。只返回临时桌位引用、建议枚举和剩余有效秒数。禁止暴露 inspect 全量结果、ack、写入、图像和原始证据。当前不注册工具或启动服务。

在仓库根目录运行 node --test shift/phase1/agent/*.test.mjs。测试只验证合成输入下的判断和调用边界。实板取帧、close、busy 占用/释放/冲突拒绝、无密钥 fail-closed、配置个人 Key 后的真实云端视觉+决策闭环，以及主服务 `live` 模式下的真实界面/API 验收（`live-verify.mjs`，T03 取帧至「人工核对」建议，自动轮询与限频均通过）已实测；O5/预装应用互斥、异常释放、持续温升与功耗、网络恢复、MAP 授权、真实餐位场景仍待另验。
