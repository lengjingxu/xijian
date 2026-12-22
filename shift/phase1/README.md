# 席间一期 · 本机店长巡台

## 试用

在 shift 目录使用 Node.js 26.12+。仅午市入口依赖 Node 内置模块，使用权限模式限制网络和文件访问。旧入口继续使用原技术栈。未接入相机、麦克风、真实业务或付费服务。

    npm run manager

复制终端显示的本机链接到这台 Mac 的浏览器，地址使用随机回环端口。链接只用一次，五分钟失效，店长会话一小时失效。退出后从终端 Ctrl+C 停止，重新运行获取新链接。链接等同临时访问权，请勿转发。身份基于能读取本机终端的单人持有者，未接企业身份或远程手机登录。

- 「下一条建议」推进到新卡并暂停。第一次看东厅 01 接待，第二次看 11:44:06 划菜提示。点已阅后计时保留，播放到 11:44:25，独立送达记录使卡片和复查撤回。交互模式去除脚本已阅，只有实际点击会产生回执。
- 单步推进一秒，播放和 30 倍速按虚拟时钟展示。时钟属于席间宿主，关页不会暂停。重新开始换运行编号、数据库和替身，旧回执失效。浏览器连接失败时隐藏建议，重连获取当前清单。时延统计按虚拟时间，浏览器刷新另有间隔。
- 12:02:03 的合成观察触发稍后复查。12:02:48 证据到期，复查仍在。12:04 重启后沿用原定 12:05:03，在静止时本地转待核。整理和结束分别由模拟现场投递。

## 离线边界

模拟器与计量运行在宿主。固定视觉、业务响应各在独立进程。被测进程只能读必要模块与临时库，禁外网、后代进程和继承配置。只通过进程间消息接收当步可见输入及到时回包。单写者按同刻控制、事实、到期与帧、回包、回执处理。每次应答前重新核验版本。缺替身报不可用，绝不回退线上。缺帧仍走业务时钟，不推断无人。店长服务只接受本机源和会话，预览只读取已算好的视图。无旧评测、业务录入、员工通知、结账或翻台接口。

每次启动创建独立临时 SQLite，正常退出销毁。事实和 Agent 检查点分别条件提交。状态落后时重启先本地对账，未知发送结果不重发。模拟重启覆盖关闭与重开数据库、重建设备代次及 Agent，并未在实体设备断电。故障时段无法读取的视图不能用历史卡补全。Node 权限测试针对可信本机程序的误访问，未做操作系统级隔离认证。

## 复验

在 shift 运行。单元和集成测试使用本地临时库。完整构建、浏览器验证需要已安装锁文件依赖、Chrome、FFmpeg 和 ffprobe。截图输出目录选在仓库外。

    npm run test:phase1
    npm run accept:phase1
    npm run accept:phase1 -- messages17 lunch lunch-missing R2
    npm run qa:manager -- ../../xijian-shots
    npm run build
    npm test
    node --test ../edge-runtime/test.mjs ../edge-runtime/*.test.mjs
    node verify-review.mjs

浏览器验证在 Chrome 的 1366×900、390×844、320×700 视口用滚轮抵达页底，检查页头、午市标题、最近变化的标题与首条记录、页脚可见。截图目录保留按内容高度截取的长图，scroll 子目录按实际滚动偏移保存各屏。FFmpeg 解码为 RGB 后，比对长图对应区段和每张滚动截图，输出偏移、首次可见区域、区段 SHA-256 和差异像素数。整屏重复或任一屏超过 0.1% 像素不同即失败，容差用于文字与图标边缘的渲染差异。视口验证不覆盖真机触控。

独立评分在封存后执行，按行输出摘要、计量、故障和未验原因，任一失败或未验会返回非零。V、D 是替身请求数。网络和 HTTP 用被测进程 Node 诊断事件对照权限，外部业务工具按 IPC 方法审计，按显式落座与结束核对桌次。没有做整机抓包。时间按输入投递至视图可见计算，不外推识别效果、实店价值、实际成本或板端延迟。旧验证入口的回退点为 1377094，旧 main 与 v1.0.0 在 b1041e7，复验旧版请使用单独工作树。

## 松果 CAM 边界

依据 [pineacam-docs 固定版本](https://github.com/TheNight-Watch/pineacam-docs/tree/5b67be6f38e606c253e3eb0c7772053de76e658e) 的 AGENTS、README 和 docs/01–04。默认离线模拟不变；MaixCAM2 实板原生取帧适配器与主服务 `SHIFT_MODE=live` 模式已实施并在实机联调（2026-12-21）。

- 目标是 MaixCAM2、AX630C、Ubuntu 22.04 和 MaixPy 4.12.6。实板已盘点：hostname maixcam2-943c，镜像 maixcam2-2026-11-20-maixpy-v4.12.6，MaixPy 4.12.6，Python 3.13.2，屏幕 640×480；板端无 Node/ffprobe，有 python3/ffmpeg/curl。系统和预装应用受 OTA 管理，独立应用另行打包。相机、麦克风、扬声器各自独占。使用相机、麦克风或模型会话时按手册维护 /maixapp/modelbest/run/busy，异常也须释放。拍摄后完全 close 再请求模型，防止 AX_POOL 错误。实板采集适配器（shift/device/maixcam2.mjs + 板端 maixcam2_capture.py）经 SSH 原生取 640×480 单帧：O_EXCL 申请 busy（已有标记拒绝且不删）、等 AE 稳定、to_jpeg、close、finally 释放 busy，校验板上 sha256 后由 Mac 侧 FFmpeg 裁剪，再经 authorize 进入 station.camera；未改动 /maixapp/modelbest 预装目录。实板验证了取帧、busy 冲突、close 后重开和无密钥 fail-closed；仍未验证 O5/预装应用同时占用时的互斥。
- 常态按区域在本地判变化。稳定、越界、反光/收据等隐私边界、遮挡、过期或撤权时不发图；按 2026-12-22 主人新决定，人脸不再作为隐私拦截项，允许本地人脸识别与保存用于回头客/二次到访判断。离线 `npm run manager` 可加 `SHIFT_FACE=1` 与 `shift/data/face-samples.json` 展示店长端回头客提示（不派单/不关单/不改回放摘要）；主服务 `SHIFT_MODE=live SHIFT_FACE=1` 时取帧后自动识别并投到值班台，失败/无脸/超时/busy 降级不阻断取帧。未来仅在允许且必要时调用视觉。实时 O5 每秒一个 Unit，视频模式每个 Unit 恰好一帧，静音仍要发音频，不用于常态巡查。O5 视频交互必须与自主采集互斥。
- 扫码设备凭证仅用于预装应用和 O5 前台。自写应用直连 MAP 另需个人 Key，后台委派另配且默认关闭。实机联调只在环境变量 MODELBEST_API_KEY 存在时发送当前裁剪帧；未配置时不发图，station 按设计转 offline（已实测）。旧版保留 MiniCPM-V-4.7-35B-A3B 和 MiniCPM5-15B-A2.5B 的历史接口与合成样本，后者并非此手册列出的文本型号，实际可用性须另核。实机联调未联网查询云模型。
- 后期如经批准，可将脱敏摘要只读查询经本地 HTTP JSON POST 或 Streamable HTTP MCP 提供给 O5。显式限定工具白名单，禁止省略 MCP tools，关闭 background。不得开放回执、业务操作、时钟、原图、完整账本。O5 对话 SQLite 不作桌次依据。当前未注册工具，未启动 O5、后台委派或语音。
- 已实测：MaixCAM2 实板盘点、板端原生取帧（640×480、AE 稳定、sha256 一致）、close 后重开、busy 占用/释放与冲突拒绝、按登记选区裁剪、authorize 进入 station.camera、无密钥 fail-closed；配置个人 MODELBEST_API_KEY 后，同一条 e2e 已跑通真实云端闭环：裁剪帧发往 MiniCPM-V-4.7-35B-A3B 返回结构化事实，事实+桌次上下文发往 MiniCPM5-15B-A2.5B 返回决策，station.camera 到达 ready（本例视觉判为非餐桌、端侧 protect 收敛为「人工核对」，未自动派单）。主服务实机模式（`SHIFT_MODE=live`）已接入同一适配器：`shift/device/live-service.mjs` 包 `createMaixcam2Adapter`，默认监听 127.0.0.1，`GET /api` 暴露逐桌实机状态与视觉观察/温度，`GET /live/frame/T0x` 只返回最近一帧裁剪图，`POST /live/refresh/T0x` 触发立即取帧并按 station 限频/串行；界面「值班台 → 本桌 Agent」显示实机帧、视觉观察、云端决策与 protect 后的建议（标题、理由、复查秒数、人工核对/等待等），无 Key 时报错但不发图，失败/busy 时落 offline 并退避，不伪造结果。验收：`cd shift && node device/live-verify.mjs --table T03`（真实取帧→云端视觉/决策→界面与 API 校验→自动轮询→限频提示→截图/报告写入 `shift/data/maixcam2-live/`，已全项通过）；单测 `node --test device/maixcam2.test.mjs device/live-service.test.mjs`。
- 仍待独立验证：O5/预装应用同时占用的互斥与异常中断后的 busy 清理、自动上传与遥测审计、权限撤销、帧龄和时钟回拨、持续功耗与温升、触屏私密性、网络恢复、MAP 授权、板端 launcher 释放媒体池后的稳定性，以及真实门店同桌全流程；当前验证场景为无顾客的桌面/床铺（模型判非餐桌，故 protect 人工核对），未做真实餐位杯盘场景。板端无 Node，当前裁剪与 station 宿主在 Mac 侧。未绑定设备、接入 POS、拍摄演示。
