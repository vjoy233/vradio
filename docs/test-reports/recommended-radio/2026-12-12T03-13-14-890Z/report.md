# 第三上游 C2 测量

- commit: 2e447de2b77134821205ffbf0cabd6b6b65ef0ae
- 许可: {"spdx":"CC0-1.0","path":"LICENSE","sha":"0e259d42c996742e9e3cba14c677129b2c1b6311"}
- 时间: 2026-12-12T03:13:14.890Z
- 测量脚本 commit: 38ab899b2613571495c6dbee553131afb1b7bed9（tools/measure-recommended-radio.js / update-sources.js）
- 探测设置: {"limit":5000,"seconds":1200,"concurrency":4}
- 文件数: 17
- 上游错误: 无
- 代理态: {"winhttpDirect":true,"proxyEnable":"ProxyEnable REG_DWORD 0x0","proxyServer":"ProxyServer REG_SZ http=localhost:1080;https=localhost:1080;ftp=localhost:1080","autoConfigUrl":null}
- 出口佐证: [{"url":"https://ipinfo.io/json","ip":"61.170.159.72","error":null,"status":200},{"url":"https://myip.ipip.net/json","ip":"61.170.159.72","error":null,"status":200}]
- 环境: {"platform":"win32","release":"10.0.19045","node":"v24.15.0","githubTransport":"gh api","probeTransport":"Node http/https 直连，不读取代理环境变量；系统路由未知","proxyVariables":[],"systemProxy":{"winhttpDirect":true,"proxyEnable":"ProxyEnable REG_DWORD 0x0","proxyServer":"ProxyServer REG_SZ http=localhost:1080;https=localhost:1080;ftp=localhost:1080","autoConfigUrl":null},"egress":[{"url":"https://ipinfo.io/json","at":"2026-12-12T03:18:58.140Z","status":200,"body":{"ip":"61.170.159.72","city":"Shanghai","region":"Shanghai","country":"CN","loc":"31.2222,121.4581","org":"AS4812 China Telecom (Group)","postal":"200000","timezone":"Asia/Shanghai","readme":"https://ipinfo.io/missingauth"}},{"url":"https://myip.ipip.net/json","at":"2026-12-12T03:18:57.737Z","status":200,"body":{"ret":"ok","data":{"ip":"61.170.159.72","location":["中国","上海","上海","","电信"]}}}]}
- 耗时: 343250 ms，探测 324851 ms
- 统计: {
  "raw": 940,
  "unique": 470,
  "exactOverlap": 13,
  "exactOverlapRate": 0.027659574468085105,
  "normalizedOverlap": 13,
  "normalizedOverlapRate": 0.027659574468085105,
  "possibleNameOverlap": 3,
  "selected": 470,
  "capTruncated": 0,
  "tested": 470,
  "untestedSelected": 0,
  "ok": 356,
  "survivalRate": 0.7574468085106383,
  "newOk": 345,
  "logoCoverage": 0,
  "genres": {
    "all-stations": {
      "tested": 470,
      "ok": 356,
      "rate": 0.7574468085106383
    },
    "decades-oldies-nostalgia": {
      "tested": 24,
      "ok": 20,
      "rate": 0.8333333333333334
    },
    "rock-indie-alternative-country-folk": {
      "tested": 26,
      "ok": 20,
      "rate": 0.7692307692307693
    },
    "reggae-dub": {
      "tested": 12,
      "ok": 7,
      "rate": 0.5833333333333334
    },
    "video-game-chiptune-soundtracks": {
      "tested": 28,
      "ok": 24,
      "rate": 0.8571428571428571
    },
    "electronic": {
      "tested": 52,
      "ok": 37,
      "rate": 0.7115384615384616
    },
    "funk-soul-hip-hop-disco": {
      "tested": 35,
      "ok": 23,
      "rate": 0.6571428571428571
    },
    "classical-opera": {
      "tested": 18,
      "ok": 13,
      "rate": 0.7222222222222222
    },
    "news-spoken-word": {
      "tested": 8,
      "ok": 7,
      "rate": 0.875
    },
    "world-regional": {
      "tested": 17,
      "ok": 14,
      "rate": 0.8235294117647058
    },
    "global-independent-online-communities": {
      "tested": 113,
      "ok": 87,
      "rate": 0.7699115044247787
    },
    "ambient-lo-fi-chill": {
      "tested": 37,
      "ok": 28,
      "rate": 0.7567567567567568
    },
    "jazz-blues": {
      "tested": 39,
      "ok": 29,
      "rate": 0.7435897435897436
    },
    "metal-heavy": {
      "tested": 14,
      "ok": 11,
      "rate": 0.7857142857142857
    },
    "campus-public-radio": {
      "tested": 28,
      "ok": 25,
      "rate": 0.8928571428571429
    },
    "christmas-holiday": {
      "tested": 5,
      "ok": 2,
      "rate": 0.4
    },
    "experimental-nerdy-scanners": {
      "tested": 14,
      "ok": 9,
      "rate": 0.6428571428571429
    }
  },
  "codes": {
    "OK": 356,
    "NETWORK": 102,
    "SHORT_BODY": 12
  },
  "errno": {
    "ECONNRESET": 1
  },
  "exceptions": 0,
  "latencyMs": {
    "min": 156,
    "p50": 1552,
    "p90": 4526,
    "p95": 6005,
    "max": 6015
  }
}
- 限制: URL 确定性排序截取，非随机样本；截止仅阻止启动新请求，已运行请求按默认超时收尾。；checkDetail 不保留独立 errno 字段；仅从 why 提取可见 errno，其他不可得。；OK 仅字节/协议通过，不保证内容正确；未做试听。；出口与代理态核查仅为佐证，不证明国内直连，也不证明每个目标路径无透明代理或 VPN。；本工具不判定达标；阈值算术见 tools/c3-evidence.js，其 decision 恒为 NO_GO。
