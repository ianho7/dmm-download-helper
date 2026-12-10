# Issue #9 诊断：抓到的 key 解密后花屏（ClearKey RSA 包裹键）

- 诊断日期：2026-12-10
- 对应 issue：[ianho7/dmm-download-helper#9 key无法解密](https://github.com/ianho7/dmm-download-helper/issues/9)
- 复现脚本：`.scratch/issue-9/repro-clearkey-rsa.mjs`（失败退出码 1）
- 一句话结论：**DMM 的 `/drm/clearkey/license` 响应里的 `k` 是 RSA-OAEP(SHA-256) 包裹后的 256 字节密文，不是 16 字节内容密钥；扩展把密文的头 16 字节当成密钥，于是每次播放都得到一个"新 key"，所有解密结果都是花屏。真正的明文 key 只存在于播放器解密后传给 `MediaKeySession.update()` 的那份 JSON 里。**（2026-12-10 已在真实账号上抓包实测确认，见 §2.4）

---

## 1. 现象

Issue #9 的描述：

> 用一键复制 m3u8dl 命令下载一看视频文件还是花屏的，下载未解密文件后用 shaka 和 mp4decrypt 解密文件依旧花屏

评论区的补充与本案完全吻合：

- `phoenix1337-personal` 贴出 N_m3u8DL-RE 日志：`[h264] top block unavailable for requested intra mode`、`[aac] SBR was found before the first channel element` —— 音视频**都被用错 key 解了一次**，所以是"花屏"而不是"文件没解密"。
- `17OOItasha`：`提取的key是错误的，会动态变化，实际上key是不变的` —— 这正是 RSA-OAEP 随机填充造成的外观。

## 2. 证据链

### 2.1 DMM ClearKey 协议是 RSA 包裹的

`https://mlic.dmm.co.jp/drm/clearkey/license` 的请求/响应（见 [DevLARLEY/ClearKeyRSA](https://github.com/DevLARLEY/ClearKeyRSA/issues/1)，2024 年 DMM 实测）：

```text
请求: { kids: ["<b64url KID>", ...], type: "temporary", spki: "<base64 DER SubjectPublicKeyInfo>" }
响应: { keys: [{ kty: "oct", kid: "<b64url 16B>", k: "<b64url RSA-OAEP-SHA256(16B key)>" }], type: "temporary" }
```

播放器自己生成一对 2048 位 RSA 密钥，把公钥（`spki`）发给许可服务器；服务器用它对每个 16 字节内容密钥做 RSA-OAEP 加密。播放器再用自己的私钥解密，把**明文 JWK** 交给 `MediaKeySession.update()`。

也就是说：

- 内容密钥（16 字节）**恒定不变**；
- 许可响应里的 `k` 是 **256 字节密文**（base64url 后 342 字符），**每次播放都不同**（OAEP 随机填充）。

### 2.2 两个抓包体积精确对上

[docs/fix-report-issue-8.md](docs/fix-report-issue-8.md) 记录了两条采集路径的实测体积：license 响应 **1605 字节**、`update` 载荷 **325 字节**，都解析出 4 个 key。用真实 RSA-OAEP 生成 4 个 key 后序列化：

```text
4 个 RSA 包裹 key 的 license 响应 JSON : 1605 字节   ← 与实测完全一致
4 个明文 JWK 的 update 载荷 JSON       :  325 字节   ← 与实测完全一致
包裹后 k 的 base64url 长度              : 342 字符（=256 字节密文）
明文 k 的 base64url 长度                :  22 字符（=16 字节）
```

体积逐一吻合，说明 1605 字节那份就是**RSA 密文**，325 字节那份才是**明文内容密钥**。

### 2.3 扩展把密文当密钥用

[public/injected.js](public/injected.js#L304)：

```js
const parsedKeys = json.keys.map(kObj => ({
    kid: base64ToHex(kObj.kid),
    k: base64ToHex(kObj.k),                 // 256 字节密文 -> 512 个 hex 字符
    k32: base64ToHex(kObj.k).substring(0, 32) // 直接砍成 16 字节，伪装成一个"key"
}));
```

- 对 1605 字节的 license 响应：`k` 解出 256 字节，`.substring(0, 32)` **静默截断**成 16 字节垃圾；
- 对 325 字节的 update 载荷：`k` 解出 16 字节，截断后就是真 key。

而两条路径写进的是**同一个 `pendingKeys` 槽位**，只靠 300ms 防抖决定留哪一份（[public/injected.js](public/injected.js#L316-L360)、[public/injected.js](public/injected.js#L455-L471)），没有任何"key 必须是 16 字节"的校验：

- 一旦 license 原始响应后到（或 update 路径没被采到），popup 展示/复制出去的 `k32` 就是 OAEP 密文的头 16 字节；
- KID 本身没有被加密，所以 KID 是对的 —— 于是 N_m3u8DL-RE / shaka / mp4decrypt 都能"正常"按 KID 解密，只是用错了 key，产出花屏；
- OAEP 每次加密随机，所以**每次播放看到的 key 都不一样**，而真实 key 不变。

[src/popup/App.tsx](src/popup/App.tsx#L91-L93) 直接把 `k32` 拼进 `--key kid:k32`，问题就传到了最终命令。

### 2.4 真实 DMM 实测（2026-12-10）

在真实已购内容（`video.dmm.co.jp`，品番 `midv00640`，播放器自动选择 288p）上，通过 CDP 初始脚本注入页面上下文，抓取 license 请求/响应与 `MediaKeySession.update` 入参：

| 项目 | license 响应 | EME update |
|---|---|---|
| 体积 | 423 字节（1 个 key） | 103 字节（1 个 key） |
| KID | `89a9aaff…18eda` | `89a9aaff…18eda`（同一 KID） |
| `k` base64url 长度 | 342 字符 | 22 字符 |
| `k` 解码后 | **256 字节** | **16 字节** |
| 内容 | RSA-OAEP 密文 | 真实内容密钥 |

同一次播放的时间戳：license 响应到达 `t=…2772`，响应体读完 `t=…2774`，`update` 调用 `t=…2773` —— **扩展的原始响应路径比明文路径晚约 1ms**，最后写入 `pendingKeys` 的正是密文截断值。

按出厂算法取 `k32`：

- 从 license 响应得到 `51f4785f0937f82d…`（错误；同日另一次播放得到 `a7bf787e764fab21…`，每次播放都不同）
- 从 `update` 得到 `c20d2e89d689bdba…`（正确，恒定）

单 key 的 JSON 体积同样对得上：423 字节 × 4 ≈ 1605 字节，103 字节 × 4 ≈ 325 字节，正是 issue #8 记录的两条路径体积。至此根因由"推断"升级为"实测确认"。

### 2.5 4K 多 key 实测（2026-12-10）

对 4K 内容 `sone00855` 做同样抓取（播放器在 license 之后约 2ms 即被暂停，未产生有效媒体流量）。MPD 共 9 个 Representation / 4 个 AdaptationSet，各自一个 KID：

| AdaptationSet | KID | 覆盖清晰度 |
|---|---|---|
| audio | `19c6d6ee…67d` | AAC 2 轨 |
| video (SD) | `19c6d6ee…67e` | 144p / 288p / 432p / 576p |
| video (HD) | `19c6d6ee…67f` | 720p / 1080p |
| video (4K) | `19c6d6ee…680` | rep 10，vp09.00.50.08，14.7 Mbps |

一次播放只发一次 license 请求（`kids` 18 个，含 PSSH 片段），响应 **1605 字节 / 4 个 key**，每个 `k` 都是 342 字符（**256 字节 RSA 密文**）；`MediaKeySession.update` 只调用一次，载荷 **325 字节 / 4 个 key**，每个 `k` 都是 22 字符（**16 字节明文**）。4 个 KID 的 key 全在同一次 update 里。

修复后的 `parsePlainJwkKeys`：4 个明文 key 全部接受，4 个密文 key 全部丢弃。4K 与 1080p 共用一条 license，不存在"多 key 只保留最后一个"的问题。

## 3. 复现与回归测试

```bash
node tests/clearkey-key-capture.test.mjs   # 或 bun run test
```

测试在 VM 里启动真实的 [public/injected.js](public/injected.js)（桩掉浏览器 API），用真实 RSA-OAEP 生成 license 响应，并按真实 DMM 的到达顺序（`update` 先到、license 响应体约 1ms 后到）喂给扩展，断言最终记录的只能是 16 字节明文 key。

修复前该用例记录的是 OAEP 密文头 16 字节（例如 `3047e4a3…`），修复后三个用例全部通过：

```text
PASS - license response arrives after EME update (real DMM ordering)
PASS - license response arrives before EME update
PASS - only the RSA-wrapped license response is captured
PASS - 4K: four KIDs / four keys in one update
all cases passed
```

## 4. 修复建议

### 4.1 最小修复（已实现）

[public/injected.js](public/injected.js) 新增 `parsePlainJwkKeys`：只接受解码后 32 个 hex 字符（16 字节）的明文 JWK，RSA 包裹的 256 字节 `k` 直接丢弃并打日志，不再截断；license HTTP 响应因此自然不参与生成命令，两条采集路径的先后顺序不再影响结果。

已验证：

- `node tests/clearkey-key-capture.test.mjs`：修复前失败、修复后 4/4 通过；
- `node --check public/injected.js`：语法通过。

后续可选：若某次会话只有 RSA 包裹的 key、没有 `update` 明文载荷，在 popup 明确提示"需要 EME 明文 key"，避免用户以为已经抓到 key。

### 4.2 完整方案（需要拿到明文 key 的更稳路径）

明文 key 只在播放器 RSA 解密之后出现。可选的采集点：

- `MediaKeySession.prototype.update` 的入参（现状已有，且实测 325 字节就是明文）；
- 或 hook `crypto.subtle.decrypt`（RSA-OAEP）拿明文，再 hook `crypto.subtle.exportKey` 拿 `spki` 对应的私钥——后者侵入性更强，非必要不做。

评论里提到的 WidevineProxy2/wvd 是 Widevine 路线，对 ClearKey-RSA 这套协议不适用；"实际上 key 不变、需要算法"这个判断是对的，只是"算法"就是 RSA-OAEP 解包。

### 4.3 回归测试

[tests/clearkey-key-capture.test.mjs](tests/clearkey-key-capture.test.mjs)：在 VM 中启动真实的 `public/injected.js`，给定 RSA 包裹的 license 响应 + 同一 key 的明文 update 载荷，断言产出的 `--key` 必须等于明文 key、与播放次数无关，并覆盖 4K 四 key 场景。`bun run test` 运行。

## 5. 已确认与仍未验证

已确认（真实账号实测）：

- 1080p（§2.4）：license 响应 `k` 为 256 字节 RSA 密文，`update` `k` 为 16 字节明文，KID 完全一致；
- 扩展的原始响应采集路径后到，因此修复前记录的是错误 key；错误 key 每次播放都变，正确 key 恒定；
- 4K（§2.5）：一条 license / 一次 update 覆盖 4 个 KID（audio + SD + HD + 4K），4 个明文 key 均在 325 字节的 update 载荷里；修复后全部保留，密文 key 全部丢弃；
- 回归测试 `tests/clearkey-key-capture.test.mjs` 覆盖了单 key、次序反转、只有密文、4K 四 key 四种场景。

仍未验证：

- 若某次会话只抓到 license 响应、没有 `update` 明文载荷（例如播放器换了实现），扩展会记录不到 key；可在 popup 补一条明确提示。

## 6. 浏览器内验收（ego lite，2026-12-10）

- 环境：ego lite 0.6.4.33（Chromium 158），unpacked 安装，扩展 ID `oomenibggcohimaakebgmmijmdgifnjf`。
- 修复前（旧构建）：实际播放 `midv00640`，popup 记录 `k = 8aee9f9b…`（512 hex，即 256 字节密文被截断），与实际明文 key 不符。
- 修复后（v1.0.3）：同一内容一次播放，popup/storage 记录 `89a9aaff…:c20d2e89d689bdba47788f71df0d6579`，与同时独立抓取的 `MediaKeySession.update` 明文 key **完全一致**；`k32 === k`，长度 32 hex，popup 渲染 `--key 89a9aaff…:c20d2e89…`。
- 播放取 432p，license 后立即暂停，流量可忽略。
- 构建产物：`release/crx-dmm-download-helper-1.0.3.zip`（dist 打包）。
