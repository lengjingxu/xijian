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

## 关系、补偿与恢复

- manager_confirmed_join 传 cycle、to，manager_confirmed_unlink 传 cycle、tableKey。绑定可传 lineId 和 qty，支持同账行分给多个桌次。manager_confirmed_unbinding 只结束指定关系。manager_confirmed_split 传 cycle、bill、lineId 和 allocations 数组，每项为目标 {bill,lineId,qty,deliveredQty}。目标行应已存在，分配的有效数量和已送达量须分别守恒。数量最多六位小数。
- 订单的 sourceVersion 在本模拟源内按正整数递增。header / partial / full 是快照范围。补单使用 detail_snapshot。issues 保留隔离原因，intents 记录 detail_by_id 和 resolvedBy。sync_page 传 partition、cursor、success、complete，失败不推进。sync_watermark 只推进 syncedCheckoutTime。整个模块不执行补查。
- mapMeituan(input, {orgId,poiId,storeKey,tableKeys}) 返回待 ingest 的事件数组。仅收 env 为 offline 的合成包，需 msgType、msgId、orgId 或 opBizCode、receivedAt。支持 18207.orderDetailRmsVO、18208.syncedCheckoutTime、A08.orderList、A11.refundOrderBase、L03.tableOrders。1810017 缺可靠行号只留待核。tableKeys 由宿主按外部桌 ID 提供。只接受明确堂食，退量语义不清按部分详情处理。模拟不验证真实签名、权限或厂商版本语义。
- Agent 使用 tables 定位活动桌次，先检查 clockTrusted、cycle.frozen 和 binding，再读 cycle.lines。不能把历史 occupancies 或 history() 当当前观察。视觉观察从 capturedAt 起 45 秒、桌况 30 秒、订单行 300 秒失效。送达量只表示已独立确认的部分。
- 每次追加在同一个 SQLite 事务内写收据、事件，按提交顺序重算投影并保存摘要。rebuild() 强制重建并返回当前快照。全量重算适合小型离线剧本，未测大库吞吐。saveAgent 是独立的条件提交，序号不匹配返回 false。若在事实提交后、Agent 保存前中断，重启须先用最新事实对账再展示，禁止恢复时补发请求。Agent 检查点校验失败会显式报错。

在仓库根目录运行 `node --test shift/phase1/memory/*.test.mjs`。测试仅使用内存或临时 SQLite。
