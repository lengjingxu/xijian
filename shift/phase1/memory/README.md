# M1 离线记忆

仅供单进程、单写者、合成输入。用 Node 内置 node:sqlite，每次运行给独立空库，同一 storeKey、runId 才能重开。宿主按到达顺序同步 ingest，同刻先事实再取快照，最后由 Agent 处理到期与已阅。

```js
import { createMemory } from './index.mjs'
let now = Date.parse('2026-12-16T11:30:00+08:00')
const memory = createMemory({ path: ':memory:', storeKey: 'lunch', runId: 'demo', clock: () => now })
memory.ingest({ eventId: 'E1', kind: 'host_confirmed_seating', visit: 'V01', cycle: 'L01', tableKey: 'T1', occupancy: 'O1', occurredAt: now, receivedAt: now })
now += 120000
memory.ingest({ eventId: 'E32', kind: 'order_snapshot', tableKey: 'T1', bill: 'B01', sourceVersion: 1, status: 'ordered', lines: [{ lineId: 'I1', sku: 'S1', count: 1, marked: false }], occurredAt: now, receivedAt: now })
memory.ingest({ eventId: 'E33', kind: 'manager_confirmed_binding', cycle: 'L01', tableKey: 'T1', bill: 'B01', receivedAt: now })
const {tables, cycles, bills} = memory.snapshot()
// tables.T1 -> {tableKey:'T1', cycle:'L01', occupancy:'O1', bindingRev:2, ...}
// cycles.L01 -> {cycle:'L01', visit:'V01', tableKey:'T1', state:'seated', orderKnown:true, bills:['B01'], ...}
// bills.B01 -> {binding:'confirmed', sourceVersion:1, status:'ordered', lines:[{lineId:'I1', confirmedServed:0, ...}], ...}
memory.close()
```

- 时间收带时区 ISO 或毫秒，输出毫秒。无 occurredAt 时业务时长起点为空，人工关系从 receivedAt 生效。04:00 上海换日。返回 {status,eventId,seq}，status 为 accepted、duplicate、stale、conflict、pending、ignored 或 rejected。
- 支持夜间 17 条原始 kind。另收 manager_confirmed_greeting、manager_confirmed_no_order、manager_confirmed_away、manager_confirmed_return、manager_confirmed_departure、manager_confirmed_payment、manager_confirmed_cleanup（传 cycle），kitchen_done（bill、lineId），manager_confirmed_delivery（cycle、bill、lineId、qty），manager_confirmed_move（cycle、from、to）。manager_ack 由 Agent 处理。
- snapshot() 返回 storeKey、runId、lastSeq 和按 ID 索引的 tables、cycles、bills、visits、occupancies、refunds。cycles[id] 含 occupancy、bindingRev、rev、seatedAt、greetedAt、awayAt、returnedAt、departedAt、paidAt、cleanedAt、endedAt、paymentReview、paymentVerified、orderKnown（null 未知、false 明确未点）、lines、evidence（事件号数组）。state 为 seated / away / departed / ended。lines 含 bill、lineId、count、retiredQty、confirmedServed、orderedAt、marked、kitchen、stale。bill.binding 为 pending / confirmed / recheck / closed。
- saveAgent(data, expectedSeq) 在当前 lastSeq 条件下保存 Agent 的纯 JSON 检查点，loadAgent() 读回或返回 null。宿主只传去图、去原答的复查、回执、撤回、请求及计时状态。重启必须用新快照的占桌段、绑定版、事实版与绝对期限核销旧状态，不能重发未知结果的请求。
