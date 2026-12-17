# M3 离线回放接口

在仓库根目录使用 Node ESM。所有数据为合成。每轮由宿主创建独立的离线库和运行编号，空库开始。严禁把本目录挂入被测进程。宿主只通过 IPC 向被测端转发当前步，并在外部计量所有发送和副作用。

	test -d shift/phase1/sim && node --test shift/phase1/sim/*.test.mjs
	node shift/phase1/sim/cli.mjs lunch 17
	node shift/phase1/sim/cli.mjs messages17 17

~~~js
import { runScenario, createReplay } from './shift/phase1/sim/index.mjs'
const options = {
  scenario: 'lunch', seed: 17,
  async step({ now, events, frames }) {
    // 在宿主里依次处理控制、事实、帧与期限、已阅，返回当前视图。
    return { now, snapshot, receipts, agent }
  }
}
const sealed = await runScenario(options)
const replay = createReplay(options)
await replay.next()
replay.setSpeed(120)
await replay.play() // 可由另一按钮调用 replay.pause()
~~~

- scenario 取 lunch（店键 lunch，11:00 至 13:30，每秒三桌）或 messages17（sim-store，23:38 至次日 04:12，无图）。按接收时间分组，UTC 毫秒，上海 04:00 换日。now 单调递增。默认直接推进，暂停和倍速只改墙钟等待。
- events 为扁平事件，均有 eventId、kind、receivedAt、storeKey。跨日保留原始 kind、bill、lines、sourceVersion、cycle 等字段，缺 occurredAt 不补。午市沿用同形状。manager_ack 请匹配当前卡并调用 ack，sim.* 是宿主控制，不送 M1。其余依次 ingest 后用 snapshot() 和当步业务输入 tick。receipts 按业务输入顺序，agent 为 inspect()。无投递的步照常处理计时。
- frames 为同帧分桌数组，含 tableKey、device、boot、frameSeq、capturedAt、regionRev、cropDigest、quality、grid、observationId。只发低清格值及不带语义的观测号。
- 回放返回封存的 {scenario,storeKey,seed,steps,deliveries,inputDigest,outputDigest,timeline}。评分在封存后单独运行。缺快照、计量、拒绝或隔离证据均不能推断通过。命令行用于验证合成脚本，不能验证真实识别或实店价值。
