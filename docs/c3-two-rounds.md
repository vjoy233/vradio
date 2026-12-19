# C3 两轮复测：预登记与操作手册

阈值与人工门见 [c3-recommended-radio-gate-2026-11.md](c3-recommended-radio-gate-2026-11.md)，算术口径见 [c3-offline-evidence.md](c3-offline-evidence.md)，放行进度在 issue #138。本页只规定「怎么跑出可复核的两轮证据」。跑完不等于放行：`tools/c3-evidence.js` 的 `decision` 恒为 `NO_GO`，算术通过只说明自报数据的结构和算术达标。

## 预登记

为避免事后挑样本，下列各项在第一轮之前写定。任何一项要改，两轮都重跑。

| 项 | 固定值 |
|---|---|
| 上游 commit | `2e447de2b77134821205ffbf0cabd6b6b65ef0ae`（冻结时上游最新提交，2026-12-11）。C2 钉的 `27dd873…` 已落后两周，上游每日自动更新，故不沿用 |
| 候选全集 | 该 commit 下 `playlists/*.m3u` 的全部去重 URL，不截断（17 个文件，470 个 URL，与主库精确重叠 13 个）。`all-stations` 是聚合清单，不计为流派 |
| 测量脚本 | `tools/measure-recommended-radio.js` 与探活引擎 `update-sources.js` 两轮逐字节相同，各记 git blob SHA（`scriptCommit` 与 `engineBlob`），仓库里的其它提交可以不同；任一文件有未提交改动时脚本拒跑 |
| 探测参数 | 4 并发、`--limit 5000`、`--seconds 1200`（截止只阻止启动新请求，已发请求按默认超时收尾） |
| 主库 | 两轮与合成使用同一提交的 `radio.txt`。转换器会逐个核对重叠标记，主库对不上就拒绝合成；重复行在 `evidence.mainUrls` 精确去重并保留首次顺序，候选重叠仍按 URL 集合计算 |
| 分类映射 | `docs/c3-category-map.json`，目前是草案。映射不影响测量，只影响算术分母；负责人应在看到结果前确认，看过结果后再调整须在 issue #138 记录理由 |
| 时间窗口 | 第一轮：2026-12-12 上午（UTC+8）。第二轮：与第一轮间隔至少 48 小时，且处于不同时段（第一轮在上午，第二轮安排在晚间）。转换器要求第二轮晚于第一轮至少 48 小时；上午/晚间仍需负责人按预登记核对，工具不推断时段 |
| 阈值 | 门禁文档「C3 推荐接受阈值」第 1–5 条，不改；不得缩小样本范围或把未测 URL 计入成败 |

两轮的测量脚本与探活引擎必须逐字节相同，转换器按 blob SHA 比对，对不上就拒绝。每轮 `startedAt` 还必须是带时区的完整 ISO 时间，两轮 `probeSettings` 必须存在且完全一致（对象键顺序不计）；不满足就拒绝。在没有第二轮时可以先出单轮初筛清单安排试听：

```bash
node tools/c3-rounds-to-evidence.js \
  --round docs/test-reports/recommended-radio/<第一轮>/report.json \
  --shortlist docs/test-reports/c3-evidence/<日期>/round1-shortlist.md --per-category 8
```

单轮清单只用于安排试听，不构成轮次证据；第二轮完成后以两轮均 OK 的清单为准。

## 操作步骤

1. 第一轮：

   ```bash
   node tools/measure-recommended-radio.js --commit 2e447de2b77134821205ffbf0cabd6b6b65ef0ae --limit 5000 --seconds 1200
   ```

   报告落在 `docs/test-reports/recommended-radio/<起始时间>/report.{json,md}`，连同 `scriptCommit`、出口与代理态佐证一起提交。
2. 第二轮：到了预定窗口，在同一提交上原样重跑第 1 步的命令。
3. 合成并检查：

   ```bash
   node tools/c3-rounds-to-evidence.js \
     --round docs/test-reports/recommended-radio/<第一轮>/report.json \
     --round docs/test-reports/recommended-radio/<第二轮>/report.json \
     --out docs/test-reports/c3-evidence/<日期>/evidence.json \
     --shortlist docs/test-reports/c3-evidence/<日期>/listening-shortlist.md
   ```

   输出里的 `arithmetic` 是算术结论，`failures` 列出没过的门，`decision` 仍是 `NO_GO`。可以另跑 `node tools/c3-evidence.js <evidence.json>` 独立复核；它的退出码 0 只表示算术通过。
4. 真人试听：按 `listening-shortlist.md` 试听，结果记入 issue #138。探活 OK 不证明可听、内容匹配或版权/品牌无风险。

## 各工具的边界

- 测量器只经 `gh api` 读取固定 commit 的上游（并校验 LICENSE 为 CC0-1.0），逐个 `checkDetail`。它记录的出口与代理态只是佐证，不证明国内直连，也不证明每个目标路径没有透明代理或 VPN。
- 转换器只读报告、映射与主库，只写 `--out` / `--shortlist`。两轮的 commit、`scriptCommit`、候选集或流派不一致，`startedAt` 不是合法 ISO 或第二轮晚于第一轮不足 48 小时，`probeSettings` 缺失或不同，候选不符合 sidecar 契约，主库与测量时不一致，都整体拒绝。映射为 `null` 的流派不进候选也不进分母，但会单独计数输出，防止借剔除小类抬高存活率。转换器只校验声明格式与一致性，不能证明报告真实生成或时间戳未被改写。
- 试听清单每个分类先列两轮均 OK 的候选（按两轮中较慢的延迟升序）；两轮均 OK 不足 3 台的分类另列仅一轮 OK 的候选，是否补听由负责人决定。

## 运行记录

| 时间窗口（UTC） | 报告目录 | 说明 |
|---|---|---|
| 2026-12-12T03:13:14 | `recommended-radio/2026-12-12T03-13-14-890Z/` | **作废，不参与算术。** 当时脚本身份取仓库 HEAD，口径有缺陷（脚本未变而仓库多一个提交就会与第二轮对不上）；改取 blob SHA 后，该报告没有 `engineBlob`，转换器会拒收。结果留档：470/470，OK 356（75.74%），p95 6005ms。与同一窗口内的有效运行相差约 2 个百分点，可作测量噪声的参考 |
| 2026-12-12T03:24:19 | `recommended-radio/2026-12-12T03-24-19-562Z/` | **第一轮（有效）。** 上游 `2e447de`，脚本 blob `1ce1e8d5`，探活引擎 blob 同版；470/470，OK 347（73.83%），真正新增且 OK 336，精确重叠 13，NETWORK 110，SHORT_BODY 13，异常 0；p95 6008ms（全部观察）/ 2776ms（仅 OK）；34 个探测超时。出口 61.170.159.72（上海电信，两家一致），系统代理关闭。单轮初筛清单：`c3-evidence/2026-12-12-round1/round1-shortlist.md` |
| 2026-12-19T10:36:03 | `recommended-radio/2026-12-19T10-36-03-166Z/` | **第二轮（有效）。** 晚间 18:36（UTC+8），距第一轮 7 天 7 小时；上游 `2e447de`，脚本 blob `1ce1e8d5`、探活引擎 blob 同版，`probeSettings` 一致；470/470，OK 352（74.89%），真正新增且 OK 342，异常 0；NETWORK 106，SHORT_BODY 12；p95 6004ms（全部观察）/ 3220ms（仅 OK）；31 个观察 ≥6000ms，最大 6015ms。出口 61.170.159.72、系统代理关闭，仍只是佐证 |
| 2026-12-19 | `c3-evidence/2026-12-19/` | 两轮合成 `evidence.json`（结构 VALID）与 `listening-shortlist.md`。合并算术 **FAIL**：唯一失败项「p95 > 6000ms 或无样本」；合并 p95 **6006ms**（940 个全部观察）、COVERAGE 940/940、存活 699/940（74.36%）、真正新增且 OK 356、两轮均新增且 OK 322、精确重叠 13（2.77%）、异常 0、SHORT_BODY 25（2.66%）、NETWORK 216。`decision` 仍为 `NO_GO`；不因差 6ms 改口径、重跑挑样本或调整门限 |
