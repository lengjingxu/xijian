# M3 离线餐厅回放

Node 26+，无第三方依赖。仅合成数据。每轮从独立空库开始。按接收时刻投递，上海 04:00 换营业日，内部时间为 UTC 毫秒。宿主负责权限隔离与计量，被测进程不能读取此目录、模型表、评分器、生产数据或网络。

## 复现

在仓库根目录运行。前四条可在 M3 独立工作树执行。

    node --test shift/phase1/sim/*.test.mjs
    node shift/phase1/sim/cli.mjs messages17 17
    node shift/phase1/sim/cli.mjs all 17
    node shift/phase1/sim/cli.mjs isolation 17
    node shift/phase1/sim/cli.mjs R3 17 host
    node shift/phase1/host/acceptance.mjs

- 默认 inputs 只校验投递，未接入的业务断言标 unverified。isolation 用受限子进程接收当前批次，比较隐藏标注变化、单步、加速和接收端重启后的摘要，只验证传输。
- 后两条需同一版本的 host、memory、agent 与 sim。host 模式使用隔离 SQLite、固定响应和外部计量。单场输出逐项判断，all 每行一场。CLI 在断言失败时退出 1，host 模式仍有未验时退出 2。用全量运行对照 R1-base。
- lunch 从 11:00 至 13:30，每秒同帧三桌。lunch-missing 删除 E47，检查到期隐藏和本地待核。messages17 是 sim-store 的 17 次投递，23:38 至次日 04:12，保留原事件编号和业务字段，未知发生时间保持缺失。输入已独立拆出，无外部文件依赖。
- faultScenarios 枚举 A1–A8、P1–P3、R1–R3 的分支。包括四种 180 秒边界、七类 A7 故障、分页失败、换桌复用、拆账守恒、跨店、重启、八桌排队和越权候选。故障控制必须由宿主实际执行并提供结果。

## 接口

~~~js
import { runScenario, createReplay } from './shift/phase1/sim/index.mjs'
import { scoreRun } from './shift/phase1/sim/score.mjs'

const options = {
  scenario: 'messages17', seed: 17,
  async step({ now, events, frames }) {
    return { now, ids: events.map(event => event.eventId), regions: frames.length }
  }
}
const sealed = await runScenario(options)
console.log(sealed.deliveries, scoreRun(sealed).status)
const replay = createReplay(options)
await replay.next()
replay.setSpeed(120)
replay.pause()
console.log(replay.clock())
~~~

- createReplay 支持 next、play、pause、setSpeed、clock、result。play 默认直接推进，暂停后可单步或继续。每步顺序 await。仅在最后一步封存。虚拟时间决定候选可见时刻，倍速只改变墙钟等待。
- events 为扁平输入，含 env、storeKey、eventId、kind、receivedAt、businessDay。sim.* 是宿主控制。先处理控制和事实，再 tick 处理帧与期限，最后按 cycle 匹配当下有效的 manager_ack。已阅只写幂等回执。业务适配器返回 {now,snapshot,receipts,agent}，receipts 按业务输入顺序，agent 为 inspect()。无业务投递时仍处理计时。
- frames 为同帧分桌数组，含 tableKey、device、boot、frameSeq、capturedAt、regionRev、cropDigest、quality、grid、observationId。只给低清数值和无语义句柄。输入时间线不包含 11:44:15 的隐藏送达。
- models.mjs 的 await createModels({decisions}) 启动两个独立只读查表进程，decisions 为 [可见摘要,候选] 对的数组。将 models 传入 createReplay。每步先 drain()，模型请求用 await submit('V',{tableKey,observationId,reason}) 或 submit('D',{tableKey,summary,reason})，按返回编号匹配后续答复。未命中不可用，禁止在线回退。结束时在 finally 中 await models.close()。
- scoreRun(sealed,audit) 只读封存结果。timeline 保存事件、视图变化与终点，samples 保存区域变化及异常，modelAudit.calls 记录发送边界。checks 用 now 回查，摘要校验意外改写。scoreMatrix(runs,options) 按剧本名索引，缺场或缺证据均不放行。
- audit 由隔离宿主提供 permissions、effects、ackMutations、visibility、recovery、access。R1 对照 baseline，R3 对照 replays 的 altered、single、accelerated、restart。仅评分器接收 truth。可选 prices 的 V、D 为每次请求假设单价，失败与重试计次，缺单价时估算留空。时延按最近秩给出 P50、P95、最大值及最慢桌。离线结果只描述脚本下的规则、计量与时序，不代表真实模型准确率、实店价值或实付成本。
