# M2 单店离线建议

仅使用 Node ESM 和合成灰度分格。宿主先在同一时刻合并事实、撤权和改绑，传 M1 当前有效投影，最后处理已阅。原始事件不作为可直接采信的事实。每次运行单独创建实例，clock 与 now 同步，毫秒整数。


tick 示例（由宿主注册可信的本地替身，缺失时不请求）

```js
import { createAgent } from './index.mjs'
let now = 0
const agent = createAgent({
  clock: () => now, storeKey: 'lunch', runId: 'sample',
  observe: ({sample}) => sample === 's1' ? {visible:true,seated:true,remains:null} : null,
  decide: ({action,evidence,after}) => ({action,evidence,after})
})
const snapshot = {storeKey:'lunch', runId:'sample', tables:{}, cycles:{}, bills:{}}
const frames = [{device:'D1',boot:'b1',frameSeq:1,capturedAt:now,regionRev:1,live:true,
  regions:[{tableKey:'T1',cells:Array(20).fill(80),privacySafe:true,sample:'s1'}]}]
await agent.tick({now,snapshot,events:[],frames})
const {advice,reviews,changes,receipts,counters} = agent.inspect()
```

- 同一设备每拍一帧，regions 是标定后互斥桌区。cells 是 0–255 灰度数组，走道不在数组内，可用 excluded 指定排除格下标。可选 frame.background 为公共背景灰度，frame.moved/globalLight 或 region.occluded/overexposed/overlap 均暂停判定。sample 只放合成样本短编号。禁止传媒体、答案和未来信息。
- observe 只收到当前选区的合成句柄及采样标识，返回 visible、seated、remains 三值与可选 conflict。decide 只收到临时证据引用、候选 action、复查间隔 after（秒）及最少枚举和相对时间，回传三字段或等待。两者可异步。动作沿用 welcome、chase、payment、recheck，暂离用 away，离席核实用 departure。只显示宿主固定文案。
- inspect() 和 tick 返回当前 advice、reviews、receipts、changes、counters（V/D 分计）、requests 和设备状态。卡含 adviceId、version、tableKey、cycle、occupancy、bindingRev、action、reason、evidence、expiresAt、dueAt、issueKey。已鉴权宿主调用 ack({managerRef:'m1',role:'manager',storeKey,adviceId,version,cycle,occupancy,bindingRev})。仅记幂等回执。
