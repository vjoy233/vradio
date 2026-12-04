# Android 新增台体检持久恢复

实施基线：PR #101 的 `4e8e22d`。决策见 [ADR-0004](adr/0004-android-addedcheck-recovery.md)，术语见 [GLOSSARY](../GLOSSARY.md)。本批不改变 radio.txt、radio.* 白名单或备份 v3 契约，也不涉及 C3。

## 发布与恢复

`AddedCheckRecovery` 在 `SyncBarrier.mutex` 内管理 `filesDir/added-check-recovery.json`，日志版本为 1。

1. 主库/台标下载、计算 diff 和完整新增任务容量校验均在发布前完成；轻更新把 radio/logos/meta 固定在同一个不可变发布 SHA，不会跨 default branch 代际混装。轻更新保留分类|台名 diff，全量同步保留名称 diff；任务保存发布时分类、台名与源 URL 快照，生成独立 batch/item UUID。
2. prepare 原子写入前驱 committed state、下一代 UUID/任务/目标 radio 摘要，以及 radio/logos/meta/stamp、重试/屏障/提示文件的完整原字节。校验输入、旧资产、回退材料和容量后才允许修改资产。
3. 沿用既有资产写入及可选件策略：logos 失败保旧，meta 失败清旧并在 stamp 标为不可绑定。radio、stamp 或最终发布见证失败，不提交新代际；失败退出前立即恢复，失败信息依据恢复结果生成，恢复失败则保留证据。
4. 最后原子写 committed state，包含新代际、实际四资产摘要、全部旧未完成任务与新增任务。这是发布提交点，调用方是否收到 Result 不影响待办存活。
5. 重启或下一次发布遇到 prepared，完整校验回退材料后重复回退前驱。全部恢复并核对摘要后才把日志替换成前驱 committed；回退中再次退出可继续。prepared 中的新任务不执行。
6. committed 必须与实际资产逐件吻合；不同内容、相同内容及 A→B→A 都使用独立 UUID，绝不以内容相等推断 prepare 已提交。

`LightUpdate.assets()` 在发布锁内恢复并返回资产和元数据见证的一致快照，AppVm 启动及两种同步完成均消费它。Widget 冷启读取也先在同一锁内恢复，并用 `Library.reloadReadOnly()` 装配；新鲜度事实读取同样经过恢复。原始单文件 getter 供锁内实现和测试使用。

日志损坏、未知版本、重复 ID、非普通文件、权限/读取异常、见证漂移、回退材料不一致均保留原始证据并拒绝这次发布/恢复；不把错误当空队列。AppVm 启动恢复失败时明确提示并临时使用内置库，恢复执行器不会执行未知任务。旧版无日志的 full-sync.pending 仍按既有屏障协议处理。

## 健康提交与历史回执

`HealthTransaction` 为手动、boot 静默与新增台三通道共用。Main 上取得源/配置/Library/Store 不可变快照；网络探测不持全局锁。`HealthDomain` 短锁协调发布开始/结束、Library reload/rebind/reapplyCfg、健康缓存和备份导入窗口；Store CAS 使用健康专属版本（health/cfg 写入、导入、初始化及健康提交递增，防原文 ABA）；普通键仍推进全局导入版本，但不作废健康探测。提交前重核 epoch、主库/个人文本和健康版本，冲突丢弃本轮结果，下一次重新探测。

`Store.commitHealth` 基于当前健康数据的副本，在同一个 store.json 原子替换中写健康变化与 `_androidAddedCheck:{v:1,ids:[...]}`。持久化成功后才更新 Store 和 Library 内存、显示复活，再整理队列；写失败不变更健康缓存、不发回执。提交是一次短的同步本地写，由 Main 协调，避免持久提交与 Library 缓存之间出现可插入旧整表写的空窗。

回执是历史事实，只属于 Android 私有域。普通 Store 写入、完整导入和补偿均保留它；snapshot/exportAll/便携备份只取既有白名单，不导出/导入私有历史。重复完成先查 receipt，不再调用非幂等 `Health.onDead`。队列整理失败或进程死在 health+receipt 后，重启先按 receipt 清理，不再探测该操作或增加 n。

同一轮探测命中同一台的多个未完成批次时，一次健康观察增加一次确认，同时完成这几个具体 item ID；旧 item 的回执不能确认未来批次。第二个 Library 实例重绑前核对健康基线，避免把旧缓存覆盖回 Store。

## 导入、策略及有界生命周期

完整备份导入开始即作废在飞健康快照，并在 IO 提交/补偿及 Main 重载全过程封闭健康提交；失败也必须重新加载当前 Store 后退出窗口，再重绑并持久保存健康表。历史 receipt 不因导入健康表或回滚而删除。已完成项保持终结；未完成项在新配置/健康状态下按 URL 回绑并重新探测，不重放缓存 DEAD。

恢复入口为 boot、同步结束、手动体检结束和导入结束。执行器在空闲时按 FULL_CHECK 网络策略执行：Wi-Fi 放行，蜂窝仅在用户已有允许设置时放行，需确认/禁止/离线/未知均等待，不擅自弹确认。手动请求立即作废背景提交权；取消和抢占保留任务。

每轮最多 32 个 item、两个探测 worker，按队列轮转。无进展从 60 秒指数退避到 30 分钟；有进展恢复 60 秒。回绑先要求任务源 URL 与当前台有交集，再优先命中完整 `分类|台名`；分类被移动/改名时退回 URL 唯一匹配。无分类的旧日志仍按 URL 回绑，共享 URL 歧义不会被猜测确认。隐藏、隐藏分类、全禁、失配/歧义与 NET 不完成任务，设置页显示待办及失败原因，完成轮次汇报正常/无效/网络待查和剩余任务；手动按钮保持可点，点击立即请求后台让位。任一启用源成功即活；单个启用源抛普通异常时记 NETWORK 后继续探测其余源，没有成功源且任一探测 NETWORK 时按 NET 保留，只有启用源全部有死台判据才确认 DEAD；取消异常始终向上传播。

取消单批 500 名称限制，按 RadioTxt 实际解析的有效台生成完整任务；积压最多 5000 个 item，恢复日志最多 8MiB，单个名字/源 URL 最多 1024/4096 字符。receipt 最多 20000 个，暂不 GC；容量不足明确拒绝新批次，保留旧任务和历史。隐藏/失配项可以长期待办，恢复可匹配且可测后继续；没有静默过期或丢弃通道。

保证范围是单进程被终止后重启。各文件使用 ATOMIC_MOVE；没有文件/目录 fsync，不承诺断电安全，也不支持多进程写入、人工回滚/删除私有状态或旧 APK 绕过本协议发布资产。B3/B5 真机播放、锁屏和 Widget 验收仍是独立发布门。

## 故障验证

`AddedCheckRecoveryTest` 使用真实临时文件、生产 LightUpdate/SyncEngine/Store/Library/runner、原子 writer 故障钩子和确定性协程交错。子进程用 `Runtime.halt(73)` 跳过 finally，覆盖 prepare、radio、logos、meta、stamp、最终 committed，端内同步 prepare/radio/stamp/committed，以及 health+receipt rename 后的强退。

矩阵还包括回退每步再次中断、A→B→A/相同内容代际、累计队列/旧 ack、队列清理失败、Store 写失败/CAS、手动抢占/取消、NET/隐藏/全禁/失配、共享 URL 歧义与唯一绑定混合、源/cfg/reload/rebind、真实备份提交和补偿失败、第二 Library、只读装配、第五/第六启用源判定、损坏/未知版本/重复 ID、容量边界及空批。核心断言为不丢未完成任务、未提交发布不执行、死亡次数至多一次、旧结果不覆盖新状态。

## 2026-11-30 本地验收

- 工作分支 `feat/android-addedcheck-recovery-20261130`，基于 #101 的 `4e8e22d265ae644ddf5b424f80ada0fa929cb16c`；最终实现提交与 CI 链接记录在专项 Draft PR。
- Windows / JDK 17 / 本地 Android SDK：`gradlew.bat test compileDebugAndroidTestKotlin` 成功。Debug、Release 各发现 544 项，0 失败、0 错误、2 项既有跳过；本批 `AddedCheckRecoveryTest` 各 35 项均通过，包括真实子进程强退。
- 专项 worktree `npm test`：43 个测试文件，0 失败。`git diff --check` 通过。
- 未执行真机或模拟器测试。instrumentation 仅编译通过，不作为播放、锁屏、Widget 或系统回收的设备验收证据；这些仍属于发布前设备门。

## 2026-12-04 追加验收

- 2026-12-03 review 的三项修复已落地：统一发布 SHA、完整分类键恢复、单源异常续测；健康 CAS 的既有 health/config 专属版本实现与回归保持不变。
- Windows / JDK 17 / 本地 Android SDK：`gradlew.bat test compileDebugAndroidTestKotlin` 成功。Debug、Release 各 547 项，0 失败/错误，2 项既有跳过；instrumentation 编译通过。
- `npm test`：43 个测试文件，0 失败；`git diff --check` 通过。该次提交验证阶段尚未接入设备；同一环境的模拟器实测见下一节。

## 2026-12-04 ApkStart 模拟器验收

- 运行环境：Windows 10.0.19045，ApkStart 0.6.4 内置 Android 14/API 34 `sdk_gphone64_x86_64`（AVD `apkstart`，720×1280，指定 ADB 端口 5044）。APK 通过 ApkStart 的 APK 路径安装流程写入并由 `--launch` 启动。
- Release：`assembleRelease` 成功，APK 大小 2,965,402 bytes，SHA-256 `BCAD6AA315E8007531195213EE423A254FE09F427B830FAEC985BCBF7B6464D5`，APK Signature Scheme v2 校验通过；安装后版本 0.1.0，主列表、筛选、电台详情、逐源诊断和源生命周期入口均可操作。
- 常规 instrumentation + 本机 fixture：25 项、0 失败；其中 4 项隔离设备用例按设计跳过。随后分别注入 `b3Isolated=true` 与 `observeSelfRelease=true` 重跑：B3 播放/后台/熄屏/任务移除 3 项全通过，SelfController 释放观察 1 项通过。fixture 实际收到 `/__health`、`/direct.mp3` 与切源请求。
- 设备测试发现并修复：终态清空未复位 `playWhenReady`；Full Player 错用 Standard sheet state 导致系统返回时 `hide()` 抛异常。测试同时改为通过系统级 Back 验证 ModalBottomSheet 独立窗口的返回层级。
- ApkStart 该 AVD 的 Wi-Fi 已连接并获得地址，但 guest DNS 对公网域名持续返回 unknown host；公网电台因此正确进入“源失败/网络待查”状态，没有崩溃。确定性播放验收使用仓库 Android fixture，不把该宿主网络问题误判为应用播放失败。
- 本验收证明 API 34 模拟器上的装配、播放状态机、后台/熄屏生命周期、UI 返回链和安装包启动；仍不替代 ColorOS 等实体设备、锁屏通知样式、厂商后台策略和 Widget 桌面刷新验收。
