# P0/P1 整合状态（2026-11-29）

本轮将分散的功能及修复收敛到 PR #101，保持 Draft，尚未合入 main。执行依据为实施方案 v1.2。

## 已合 main

经本轮用户明确授权，#109、#124、#128 已解除 Draft 并合并。main 为 `775b7ad53854cdd73caad62301daae6e3539bf44`，该提交 Web/Android CI 均成功。#127 改 base 到 main，在最新 main 组合上通过 MetadataNormalizerTest 和 SharedPlaylistGoldenTest，已转 Ready，尚未合并。

## 已纳入 #101

- A1 来源与质量解释、A2 Web 诊断及不可变失败事实、Android 诊断动作与请求失效守卫。
- C1 发现分组、来源/质量投影、收藏/详情动作、URL 回绑及可见入口焦点归还。
- D 双端新鲜度、轻更新逐资产回执、同步屏障三态保护和持久未知结果告警。
- B5 最近台选择组件及启动仲裁；B3 已有的设备观察代码仅纳入编译。
- Android Store 单键 checked、写失败内存回滚、版本 CAS，结合初读失败封锁、未知磁盘键保留；备份导入保持个人列表可信快照锁和逐项补偿回执。
- #100 安全整合，包含映射 IPv6 和 DNS 异常回调防御、代理主动内容类型隔离。

完整 head 为祖先的入口：#55、#56、#57、#58、#59、#60、#61、#63、#64、#66、#67、#100、#103、#104、#107、#111、#112、#113、#115、#116、#117、#118、#119、#120、#121、#122、#123。#114 的补丁已被 #119 等价包含；#110 的 checked 业务改动已通过 #118 纳入，其最后一次 runner 冲突标记清除在最终 runner 中同样满足。

以下修复按独立提交摘取，未引入 #129 的 receipt 原型祖先：

| 入口 | 原提交 |
|---|---|
| #130 导入确认身份与旧解析失败失效 | `cbe232e`、`db17f69` |
| #132 Web 体检 owner | `5c9a55a` |
| #133 Android 手动优先及后台失效调度 | `4b09001`、`99ebc39`、`7d15646`、`75d201a`、`a2fb9cb` |
| #134 服务端初读失败/未知状态保护及客户端恢复 | `ef67519`、`5522ab4`、`10e295a`、`3557540`、`e0a4cfe`、`a96e2a3`、`64aa743` |

摘取提交均保留原 SHA 注记。关闭旧入口仅表示评审已收敛到本 PR，不表示 main 已生效。#68/#70 的自连研究、#129 的未接线恢复原型仅归档，未视为已实现。

## 组合验证

- `npm test`：43 个测试文件，0 失败。
- Android 离线 `test`：Debug/Release 各 504 个用例，0 失败，各 2 skipped。
- 离线 `assembleDebug assembleRelease compileDebugAndroidTestKotlin`：成功。未执行设备测试，未操作既有 AVD。
- Chromium 正式页 smoke：60 项断言通过；H0 验证全库可见数、实际 DOM 行数一致，H1 中位 62.9ms <100ms，零 pageerror/资源错误，宿主持久数据与临时 worktree 清理门通过。
- 修正 H1 前必须重置 scope/category/keyword：此前诊断用例留下分类过滤，单记总台数会形成假性能证据。旧 8.7ms 结果不作为全库性能证明。
- 本轮三个合并候选此前在主机忙时未过本机性能门，原 main 同环境也超时；未修改阈值或将其冒充成功。当前整合按修正后的真实全库门通过，与旧基线不作严格性能对比。

日志与 JSON 原件归档于 `D:/Vibing/vradio-audit-2026-11-29/`，包括 `integration-pass2-npm.log`、`integration-complete-android.log`、`integration-jvm-results.json`、`integration-browser-full-list.{log,json}`；远端 CI 以实际最新 head 结果为准。

## 仍未完成，保持 Draft

1. Android 同步后 addedCheck 持久恢复：名单仍有仅内存及延迟执行窗口，不能以 HealthOwnership 或超限拒绝替代持久事务。发布前 durable intent、资产 witness、健康与私有 receipt 原子幂等提交、导入/rebind/体检生命周期协调及故障注入仍需实现。#129 未接线原型没有作为完成方案合入。
2. B3 服务独立生命周期、后台真实可听、锁屏/断连恢复，以及 B5 真实 AppVm 冷启动/Widget 竞态未完整证明。JVM 和设备测试代码可编译不能替代运行证据。
3. C3 维持 #102 No-Go，真实受控来源、两轮国内直连及人工试听等证据未满足，不启用生产。
4. #100 独立安全复审入口保留；现有 Chromium/fixture 证据不等于 Safari/Firefox 或真实公网逐跳验收。

远程入口收敛后保留 #100、#101、#102、#127。所有归档入口的分支及本地 archive ref 保留，恢复入口记录在外部归档。
