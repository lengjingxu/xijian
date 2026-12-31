# 03 · 示例界面 — 真实场景结果 storyboard

> 本目录保存「模型 / 端侧真实输出 + 对应界面」的示例素材。所有模型输出均来自仓库内已保存的真实云端 API 记录或 2026-12-21～12-22 实机采集，没有编造。  
> **真伪标注分三类**：
> - **【真实云端记录】**：仓库 `shift/review/records/` 中已保存的 MiniCPM-V-4.7-35B-A3B / MiniCPM5-15B-A2.5B 实测响应（2026-12-16 保存），图片为 3D 渲染或生成样本，但模型响应是真实 API 返回。
> - **【实机真实帧 + 真实云端】**：2026-12-21 晚 / 12-22 上午从 MaixCAM2 实板取帧，经真实云端视觉 + 决策，画面上有模型实时返回结果。
> - **【回放 / 测试夹具】**：`SHIFT_MODE=replay` 下的界面流程（含 `SHIFT_TEST` 固定测试夹具），用于展示状态流转；界面上的「测试夹具」徽标即表示回放，不是真实门店采集。

## 横向 storyboard（scene → 屏 → 模型看到 → 建议 → 结果）

| # | 场景（scene） | 界面截图（屏） | 模型看到（真实 raw / evidence） | 建议（云端决策 → 端侧 protect 最终） | 结果 | 素材性质 |
|---|---|---|---|---|---|---|
| 1 | 前厅全景 / 八桌选区 | `前厅-T01-T08/hall.jpg`（原图 2688×1536）、`hall-T01.jpg` … `hall-T08.jpg`（各桌裁剪 768×460） | `hall-T01.json` … `hall-T08.json`：T01–T03、T08 `occupied:true, dirty:true`；T04 `occupied:false, dirty:true`；T05–T07 `occupied:false, dirty:false`（例：T03 “坐着…桌上有使用过的碗盘、杯子和剩菜”） | 未绑定桌次与订单，云端决策均为 `wait`；端侧「等待更多证据」 | 仅作为前厅选区与视觉事实示例，不触发业务动作 | **S1 生成样本 · 标定区域** + 真实云端记录 |
| 2 | T05 离席初检 | `T05-四幕/table-left.jpg`（原图）、`table-left.json` + `table-left-count.json`；界面 `T05-step-01-leave-review.png`（replay）、`02-核心界面截图/04-review-T05-left.png`（画面核验） | 主问：`{"clear":true,"occupied":false,"dirty":false,"evidence":"桌面整洁，餐具摆放整齐，无食物残渣或使用痕迹，无人坐在桌旁。"}`；同图 count：`{"plates":3,"cups":2,"food":true}` → `conflict:true` | 云端 `wait`（“座位为空且订单为空，无法确认离席”）→ 端侧 **人工核对**：“同图两次判断不一致，须核对餐具和食物。” 30 秒后建议复查，`dispatch:false` | 初检保留人工核对，不直接开收台任务 | **3D 渲染静图 + 已保存云端实测**；界面为 replay |
| 3 | T05 3 分钟复查 | `T05-四幕/table-review.jpg`、`table-review.json` + `table-review-count.json`；界面 `T05-step-02-open.png`（replay 在 3 分钟门槛后） | 主问同上 `dirty:false`；count 同上 `plates:3,cups:2,food:true` → `conflict:true` | 云端 `wait`（“无人且seat为空，无法确认在座或离席”）→ 端侧 **人工核对**（同图不一致），30 秒 | 复查仍保留人工核对；端侧引擎 `review` 阶段在 ≥180 秒后才允许 `open` | **3D 渲染静图 + 已保存云端实测**；界面为 replay |
| 4 | T05 收台未干净（复拍返工） | `T05-四幕/table-rework.jpg`、`table-rework.json` + `table-rework-count.json`；界面 `T05-step-03-rework.png`、`T05-step-04-open-again.png`（replay `SHIFT_TEST=rework`） | 主问 `dirty:false`；count `plates:3,cups:2,food:true` → `conflict:true` | 云端 `wait`（“无人且seat为空，无法确认在座，暂不接待”）→ 端侧 **人工核对** | 真实模型在该图仍漏判；replay 夹具模拟 `verify → rework → open`，**任务保留原 taskId**，界面「复拍未通过 · 仍需收台」 | 图：**3D 渲染静图 + 已保存云端实测**；状态流转：**replay 测试夹具** |
| 5 | T05 收合格（清台后） | `T05-四幕/table-clean.jpg`、`table-clean.json` + `table-clean-count.json`；界面 `T05-step-05-closed.png`、`T05-step-07-after-flip.png` | 主问：`{"clear":true,"occupied":false,"dirty":false,"evidence":"桌面空旷无杂物，无人坐旁，无餐具或食物残留。"}`；count：`{"plates":0,"cups":0,"food":false,"evidence":"桌面为圆形木质，无餐盘、饮用杯及食物，仅有花瓶、桌牌和调料罐。"}` → 无冲突 | 云端 `wait`（“无人且无订单，暂不接待”）→ 端侧「等待更多证据」（非冲突；因未绑定订单） | 清台后被识别为 0 盘 0 杯；replay 中 `verify → close` 显示「验收通过 · 已关单」「可翻台」 | 图：**3D 渲染静图 + 已保存云端实测**；状态流转：**replay 测试夹具** |
| 6 | 离席与核款（已付款被误建议核款） | `02-核心界面截图/08-review-v1-75-payment.png`；记录 `shift/review/records/v1-75.json`、`shift/review/agent/{departed,unpaid}.json` | V1 第 75 帧 2.500s：`{"clear":true,"occupied":false,"dirty":true,"evidence":"桌面有使用过的碗盘、剩菜、纸巾和杯子，周围无人就座。"}` | `departed`：云端 `payment`（“已确认离席且账款已核，残留未清先核款”）→ 端侧 **人工核对**：“订单已核款，拦截重复核款建议。请核对离席与残留情况。”；`unpaid`：云端 `payment` → 端侧保留 `payment`（私下核款） | 演示 protect 拦截错误核款建议 | **生成视频帧（V1）+ 已保存云端实测** |
| 7 | 实机松果 CAM 现场画面（12-21 晚存档） | `实机-12-21-1797872708048/frame.jpg`（768×602）、`live-ui.jpg`、`live-ui-mobile.jpg`、`report.json`、`live.sqlite` | `report.json`：T03，frameDigest `be743d7052d0…`，视觉模型 `MiniCPM-V-4.7-35B-A3B`，决策 `MiniCPM5-15B-A2.5B`；实机画面为非餐桌（桌面/床铺），视觉返回 `clear:false, occupied:false/ null, dirty:null` | 云端 `wait`（“无在座人员且订单为空，无法确认离席或接待”）→ 端侧 **人工核对**：“视觉证据不足，不变更桌况。” 30 秒后复查，`dispatch:false` | `live-verify` 全部断言通过：实机取帧→云端→protect→界面（1440/390/320 无横向滚动），约 34.5s 自动第二轮取帧 | **实机真实帧 + 真实云端**（2026-12-21 17:05Z，T03，端口 5183） |
| 8 | 实机松果 CAM 当前画面（12-22 上午 live） | `live-5194-frame.jpg`（768×602）、`live-5194-T03-desk.png`（1440×900）、`live-5194-T03-desk-mobile.png`（390×844）、`live-5194-state.json`（09:41）、`live-5194-api.json`（09:14）、`maixcam2-real-frame-T03.jpg`（09:14 原帧） | 09:41：视觉（874 ms）`{"clear":null,"occupied":null,"dirty":null,"evidence":"图片为抽象画作局部，无清晰餐桌、人物或餐具细节，无法判断桌位状态。"}`；09:14：证据“图片内容为海浪与岩石的画作，并非餐厅桌位，无法判断桌面状态。” | 云端 `wait`（10 秒）→ 端侧 **人工核对**：“视觉证据不足，不变更桌况。”30 秒后复查；界面显示「实机 CAM」「云端建议『等待』· 端侧已拦截」「30 秒后建议复查」 | 板子 `maixcam2@10.228.11.1#maixcam2-943c`，固件 `maixcam2-2026-11-20-maixpy-v4.12.6`，温度 37.35°C；当前镜头对着画作，真实模型判非餐桌，端侧拒绝变更桌况 | **实机真实帧 + 真实云端**（2026-12-22 09:14 / 09:41，端口 5194） |
| 9 | 5181 实时 API 快照（08:38） | `5181-api-snapshot-0838.json` | T03 视觉（789 ms）：证据“图片显示的是海浪拍打岩石的风景画面，并非餐厅桌位，无法判断桌面状态。”，`clear/occupied/dirty:null` | `mode:live`，`dispatch:false`，`agentOnline:true`；T03 station `status:"refresh"`（当时正在取帧/复评） | 保留 5181 主服务当时的真实实机状态快照 | **实机真实帧 + 真实云端**（当时 5181 live 接口直接抓取） |

> 注：T05 四幕的图片是 **3D 渲染 · 独立静图（1000×700）**，不是真实门店照片；README 也明确写「两张独立图不证明同桌已在规定时间内完成收台」（`README.md`：19）。上表把「模型看到的真实输出」与「replay 流程截屏」分开标注，避免把渲染图当作实拍。

## T05 四幕与文件对照

| 幕 | 原图 | 模型输入图（768×614） | 主问记录 | 同图计数记录 | 端侧最终 |
|---|---|---|---|---|---|
| 离席初检 `left` | `T05-left.jpg`（`shift/frames/T05-left.jpg` 原样拷贝） | `table-left.jpg` | `table-left.json` | `table-left-count.json` | 人工核对（同图不一致，30s） |
| 3 分钟复查 `review` | `T05-review.jpg` | `table-review.jpg` | `table-review.json` | `table-review-count.json` | 人工核对（同图不一致，30s） |
| 收台未干净 `rework` | `T05-rework.jpg` | `table-rework.jpg` | `table-rework.json` | `table-rework-count.json` | 人工核对（同图不一致，30s） |
| 清台后 `clean` | `T05-clean.jpg` | `table-clean.jpg` | `table-clean.json` | `table-clean-count.json` | 等待更多证据（0 盘 0 杯，无冲突） |

`table-*.json` 为 2026-12-16T10:29Z 左右保存的主问真实响应；`table-*-count.json` 为 2026-12-16T10:32Z 左右保存的同图计数真实响应。`T05-*.jpg` 与 `shift/frames/T05-*.jpg` 逐字节一致。

## T05 状态流转截图（replay 测试夹具）

这组图来自 `SHIFT_MODE=replay` + `SHIFT_TEST=rework` / `normal` 的独立回放服务（30 倍虚拟时钟），界面顶部标注「测试夹具」，**不是真实门店采集**。

| 文件 | 对应状态 | 界面关键内容 |
|---|---|---|
| `T05-四幕/T05-step-01-leave-review.png` | `check → review` | T05「等待复查 / 离席 0 分」；桌面证据「无人 · 待收餐具」；测试夹具桌次 |
| `T05-四幕/T05-step-02-open.png` | `review → open` | T05「待收台」；「确认已收台并复拍」；测试夹具任务 |
| `T05-四幕/T05-step-03-rework.png` | `verify → rework` | 「复拍未通过 · 仍需收台」；桌面证据「仍有餐具，请重新收台」；同一 taskId |
| `T05-四幕/T05-step-04-open-again.png` | `rework → open` | 任务保留在原处，可再次「确认已收台并复拍」 |
| `T05-四幕/T05-step-05-closed.png` | `verify → closed` | 「验收通过 · 已关单」「可翻台」；桌面证据「无人 · 已清理」 |
| `T05-四幕/T05-step-07-after-flip.png` | 翻台后 | T05 回到「空闲 / 登记落座」，本轮归档到复盘 |
| `T05-四幕/T05-normal-*.jpg` | `SHIFT_TEST=normal` | 一次复查即通过的对照流程（01-review / 02-open / 05-closed / 07-after-flip / 08-report） |
| `T05-四幕/T05-rework-02-open.jpg`、`T05-rework-03-rework.jpg` | 返工片段 | 待收台 → 复拍未通过 |
| `T05-四幕/T05-rework-state.json`、`T05-normal-state.json` | — | 对应回放结束时的 T05 桌卡与任务快照（`dispatch:false`） |

## 目录清单

| 路径 | 内容 | 性质 |
|---|---|---|
| `T05-四幕/` | T05 四幕原图/输入图/真实云端记录 + replay 状态流转截屏 + 正常流程与返工流程夹具 | 混合：真实云端记录 + 3D 渲染静图 + replay 截图 |
| `前厅-T01-T08/` | 前厅全景生成图、8 个桌区裁剪图、8 条真实视觉记录 | 生成样本 + 真实云端记录 |
| `实机-12-21-1797872708048/` | 12-21 晚 T03 `live-verify` 存档：`frame.jpg`、`live-ui.jpg`、`live-ui-mobile.jpg`、`report.json`、`live.sqlite` | 实机真实帧 + 真实云端（唯一一份完整实机验收存档拷贝） |
| `live-5194-*`、`maixcam2-real-frame-T03.jpg` | 12-22 上午 5194 端口 live 取帧：原帧/裁剪帧、界面 1440/390 截图、两次 `/api` 状态快照 | 实机真实帧 + 真实云端（本次新采） |
| `5181-api-snapshot-0838.json` | 08:38 从 5181 live 接口抓取的 `/api` 快照 | 实机真实状态（未对 5181 做任何写入） |

## 观看方式

- 想快速看「真实模型看到了什么、端侧怎么拦」：从 `T05-四幕/table-left.jpg` → `table-left-count.json` → `02-核心界面截图/04-review-T05-left.png` 开始。
- 想快速看「真实实机」：`实机-12-21-1797872708048/frame.jpg` + `live-ui.jpg`，或 `live-5194-frame.jpg` + `live-5194-T03-desk.png`。
- 想快速看「状态机怎么走」：按 `T05-step-01` → `02` → `03` → `04` → `05` → `07` 顺序放。
