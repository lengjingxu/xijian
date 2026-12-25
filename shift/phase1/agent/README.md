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
- observe 只收到当前选区的合成句柄及采样标识，返回 visible、seated、remains 三值与可选 conflict。decide 只收到临时证据引用、候选 action、复查间隔 after（秒）及最少枚举和相对时间，回传三字段或等待。两者可异步。动作沿用 welcome、chase、payment、recheck，暂离用 away，离席核实用 departure。只显示宿主固定文案。
- inspect() 和 tick 返回当前 advice、reviews、receipts、changes、counters（V/D 分计）、requests 和设备状态。卡含 adviceId、version、tableKey、cycle、occupancy、bindingRev、action、reason、evidence、expiresAt、dueAt、issueKey。已鉴权宿主调用 ack({managerRef:'m1',role:'manager',storeKey,adviceId,version,cycle,occupancy,bindingRev})。仅记幂等回执。

## 恢复与计量

- tick 支持宿主的 online、authorized、authRev、authUntil、configRev、clockTrusted、screen。授权与时钟由宿主管理，业务投递由 M1 去重，Agent 只读已绑定的投影，用事项、证据和版本消除重复效果。无图经营事件可独立评估，纯计时只触发本地核实。
- 可注入同步 save(checkpoint)，在请求前、步末和回执时写入隔离存储。用 agent.checkpoint() 取纯 JSON，重建传 createAgent({...options,checkpoint})，首次 tick 复核范围和版本。未决发送不补发。检查点不含分格、样本或替身原答。
- rates 可指定每次 V、D 的模拟单价，默认均为零。counters.cost 是按发送边界计算的模拟总额，byTable 分桌。requests 保留原因、阶段、时间、排队时长、帧龄和结果。无自动模型重试。

## 松果 CAM 对接边界

一期离线午市保留独立测试进程、替身与虚拟时间。正式门店值班台由 `shift/server.mjs` 提供，复用复查账本的发布、撤回、取消及到期操作。实机图像只允许经授权预处理后由服务端请求指定的两个 ModelBest 模型，禁止用一期替身、POS 计时或本地语义识别补位。详见[正式实机架构与验收边界](../../LIVE.md)。
