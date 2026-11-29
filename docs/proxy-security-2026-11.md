# /proxy 主动内容安全边界（draft，不得合并）

上游响应体不可信且原先 Content-Type 原样透传：HTML/SVG 可作为同源文档，JS 可作为同源 script 执行。现仅保留列举的媒体和 HLS MIME（去参数、忽略大小写），其他归一为 application/octet-stream；响应加 `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: sandbox; default-src 'none'`。前者阻止非脚本类型作为 script/style，后者隔离可能被作为文档处理的响应；两者互补，不能仅依靠 CSP 响应头约束作为 script 引用的内容。响应体不改写，XHR 可读取 HTML/JSON 用于台标解析。未知或错标媒体归为 octet-stream，可能影响浏览器播放，须产品实测；不能以 URL 后缀推断安全类型。当前白名单未含 audio/flac、audio/x-flac、audio/x-m4a 等常见别名，均会降为 octet-stream；未验证其播放兼容，本批不盲目扩白名单。

离线真服务覆盖 HTML、SVG、JS、HTML 伪装脚本、缺失类型、音频、HLS 清单/分片和未知类型的响应头及部分响应体；原有逐跳重定向与断流测试继续执行。此前工作树手工 Playwright Chromium headless 验证：同源 script 引用 JS 上游被拒绝，变量未写入；1 秒 PCM WAV 经代理真实播放至 ended。本整合批次 npm test 32 文件通过。

# IPv4-mapped IPv6 与地址范围

规范化 IPv4-mapped 地址后按 IPv4 私网规则判定，字符串级和 DNS 连接级共用；包含 zone ID 的 IPv6 DNS 结果一律拒绝，避免 Node 接受 zone ID 而 WHATWG URL 抛异常导致进程崩溃。CGNAT 字面量现与 DNS 一样被拒，可能影响此前使用运营商内网地址的用户。非 mapped IPv6 只拦既有 ::、::1、fc00::/7、fe80::/10，并非完整全球可路由地址白名单；其他保留或特殊用途地址仍需独立评估。真实服务无放行缝验证 mapped 回环拒绝且本地 fixture 零命中，DNS 单值及 all 模拟验证 zone ID 拒绝。尚未验证无放行缝的真实上游重定向至 mapped 回环。

复审：MIME 白名单不含 JavaScript、SVG、HTML；即使上游把脚本或 SVG 谎标为白名单媒体类型，nosniff 使其不能作为脚本加载，媒体类型也不会作为 SVG 文档解析。CSP 是代理响应自己的策略：sandbox 防止作为文档导航时获得正常同源权限，default-src 进一步约束该文档加载资源；它不约束引用该响应的宿主页面，也不能单独阻止作为 script 加载，因此依赖白名单和 nosniff。新增媒体类型伪装载荷的真实服务响应头测试；`VRADIO_PLAYWRIGHT=<Playwright 模块路径> node ui-demo/proxy-security.cjs` 启动隔离服务和回环 fixture，在 Chromium 验证原 JS 及伪装 audio/mpeg 的脚本均触发 error 且未执行，并验证 1 秒 PCM WAV 真正播至 ended。此测试使用 VR_TEST_GUARD 放行本机 fixture，仅测内容与播放，不能证明生产 SSRF 护栏；其他浏览器的伪装媒体执行行为尚未自动化验证；CSP 沙箱对直接导航及嵌入文档的实际浏览器行为也尚未测试。测试清理受时限约束，检查隔离服务进程退出和临时根删除，只关闭本 fixture 的 socket；browser.close 超时只报错，不能保证浏览器进程已回收，不执行全局 kill，可能需要人工检查残留。

2026-11-29 整理复核：`ui-demo/proxy-mime-matrix.cjs` 在 Chromium 151 中实际验证 MP3/AAC/HLS × 正确、缺失、未知、HTML 错标、octet 五类 MIME，共 15 格播放时间推进，使用 ffmpeg 生成媒体与本机 fixture。该矩阵使用 VR_TEST_GUARD，不提供生产 SSRF 放行证据；不能据此声称 Safari/Firefox 或真实公网流均兼容。此前仅 WAV 的验证说明已由此补充。

安全分支同时保留 #99 的 IPv6 URL 解析失败关闭与异常 DNS all 结果处理；地址判定 catch 不包住调用方 callback，避免把调用方抛错误判为 DNS 错误并重复回调。新增 diagnostic 重定向回归只在入口 DNS 使用测试 hook，目标仍过真实 safeTarget，不是全链路无 hook 证明。

未验证：Safari 原生 HLS、Firefox/移动浏览器、实际公网电台和不借助放行缝的真实上游重定向链，其他 IPv6 特殊地址范围仍待独立评估。此分支保持安全 draft，等待复审后决定是否合并。
