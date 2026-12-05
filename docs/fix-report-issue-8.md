# Issue #8 修复报告：DMM 新播放器下的「环境不支持播放」与抓不到 Key

- 报告日期：2026-12-05
- 对应 issue：[ianho7/dmm-download-helper#8 似乎dmm升级了加密手段](https://github.com/ianho7/dmm-download-helper/issues/8)
- 涉及文件：`public/injected.js`（+56 / -4）
- 构建产物：`dist/injected.js`
- 结论一句话：**问题表现为新播放器与 `MediaKeySession.prototype.update` 包装之间存在交互；在本次对照实验中，包装会伴随 license HTTP 400，而增加函数外观伪装后播放恢复。实验支持绕开该交互，但没有单独证明服务端具体校验了哪一个原生性属性。**

---

## 1. 现象

Issue #8（2026-12-03 提交，4 条评论）描述的现场：

> 昨天各类获取 key 的工具都还能使用，今天只要一开启获取 key 的插件就提示环境不支持播放。

> 貌似开了插件就不能正常播放了，不能获取 key，但是 MPD 没问题。

> 抓 MPD 不需要开始播放...但是抓 KEY 都是视频开始播放后才能抓，现在直接不给播导致抓不了。

归纳为两条可观察现象：

1. **装了本扩展并启用后，DMM 已购视频无法播放**，播放器区域显示「お客様の環境では再生することができませんでした。」（用户转述为"环境不支持播放"）。
2. **关掉扩展可以正常播放**，但此时抓不到 Key；MPD 仍可抓取（因为 MPD 在播放前请求）。

排查过程中还遇到一个**容易混淆的现象**：非日本出口 IP 时，同一部片也会报同类错误（`DIG-SHAKA-1001`），容易被误判成"扩展导致"。两者必须用错误码区分，见 §3.1。

---

## 2. 环境与定位方法

### 2.1 复现环境

| 项 | 值 |
|---|---|
| 浏览器 | Brave 158.1.100.62（Chromium 158） |
| 扩展 | `dist/` 以 unpacked 方式加载（`D:\project\dmm-download-helper\dist`） |
| 网络 | 浏览器出口为日本（Tokyo）；对照组曾用新加坡出口 |
| 驱动方式 | Codex computer-use（截屏 + 键鼠）驱动真实浏览器；控制台输出用剪贴板回读 |
| 测试片 | `https://video.dmm.co.jp/player/?content_id=midv00640&product_id=midv00640dl6&part=1` 等已购非 VR 作品 |

### 2.2 先摸清对手：DMM 换了一整套播放前端

从 `assets.video.dmm.co.jp` 直接抓取前端资源（构建号 `pc-20261204111001-3f80a5e`，即 **2026-12-04 11:10:01 JST** 部署）后确认：

| 组件 | 事实 |
|---|---|
| 站点 | 新站 `video.dmm.co.jp`（Next.js），播放页 `/player/?content_id=…&product_id=…&part=1` |
| 播放器 | **shaka-player 4.16**（打包在 chunk `eccd5f40-…js`） |
| DRM 插件 | DMM 自研 `mlic` 插件（chunk `5532-…js`，模块 17044），挂到 shaka 上 |
| license 端点 | `https://mlic.dmm.co.jp/drm/{clearkey,widevine,fairplay}/license` |
| 清单 | 签名路径 `https://str.dmm.com/fanza_ppv/st3.0:<token>/…/-/manifest.mpd` |
| 错误码 | `DIG-SHAKA-<shaka错误码>` 或 `DIG-MLIC-<license服务端码>` |

关键点：**「お客様の環境では再生することができませんでした。」只是兜底文案**，真正的原因在后面的 `DIG-…` 码里。

### 2.3 错误码语义（决定排查方向）

| 错误码 | 实际含义 | 触发条件 |
|---|---|---|
| `DIG-SHAKA-1001` | shaka `BAD_HTTP_STATUS`（网络/清单层） | 清单请求返回非 200；**非日本 IP 时典型表现** |
| `DIG-MLIC-400` | license 请求返回 HTTP 400 | 本 issue 的真实症状 |
| `DIG-MLIC-418` | DRM 侧判定异常并阻断 | 其他 DRM 策略 |

> 第一次用新加坡出口复现时得到的是 `DIG-SHAKA-1001`，控制台显示 `str.dmm.com/...manifest.mpd` 404；切到日本出口后同一部片正常播放。这个结果说明该测试网络存在区域/网络差异，但不能仅凭一次对照断言所有非日本 IP 都会失败。

---

## 3. 根因

### 3.1 最小化与二分（bisect）

在真实浏览器里对扩展的三个钩子做开关对照（通过给 `injected.js` 加调试开关，按 URL hash 控制），每组单独重载播放页测量：

| # | 生效的钩子 | 结果 |
|---|---|---|
| 1 | XHR + fetch + MediaKeySession 全开 | ❌ `DIG-MLIC-400` |
| 2 | 只跳过 `MediaKeySession.update` | ✅ 正常播放 |
| 3 | 只跳过 `fetch` | ❌ `DIG-MLIC-400` |
| 4 | 只跳过 `XHR.open` | ❌ `DIG-MLIC-400` |
| 5 | 三个钩子全跳过 | ✅ 正常播放 |
| 6 | 装 `update` 钩子但**空转**（不解析、不 postMessage） | ❌ `DIG-MLIC-400` |
| 7 | 装钩子 + 伪装 native | ✅ 正常播放（连测两次） |

结论：

- 在这组实验中，改变 `MediaKeySession.prototype.update` 的结果与故障最相关；XHR / fetch 钩子单独开关没有改变该组结果。
- 第 6 组显示：即使是纯 passthrough 的空壳包装也会复现失败，因此问题不只在解析或 `window.postMessage` 逻辑。
- 第 7 组显示：增加 `name`、`length` 和 `Function.prototype.toString()` 外观伪装后恢复播放；这支持存在原生完整性/行为检查，但不能证明具体检查点。

### 3.2 链路还原

```
扩展在 document_start 改写 MediaKeySession.prototype.update
        │
        ▼
扩展包装 `MediaKeySession.prototype.update` 与 DMM 播放器/许可证链路发生交互
        │  本次实验观察到许可证请求返回 HTTP 400
        ▼
播放失败并映射为 `DIG-MLIC-400`
        │
        ▼
shaka 报 LICENSE_REQUEST_FAILED，mlic 插件解析错误体映射为 DIG-MLIC-400
        │
        ▼
前端统一显示「お客様の環境では再生することができませんでした。」
```

### 3.3 为什么"抓不到 Key"也是它

旧的抓 key 方式依赖播放真正开始后 shaka 调用 `MediaKeySession.update` 才能拿到明文 JWK。现在播放被卡在 license 这一步，`update` 永远不会被调用，自然一个 key 都抓不到；而 MPD 是播放前就请求的，所以"MPD 正常、Key 为空"完全吻合。

---

## 4. 修复方法

### 4.1 伪装原生函数（核心修复）

在 `public/injected.js` 的拦截器段落前新增：

```js
const nativeSources = new Map();
let toStringPatched = false;
function disguiseAsNative(fn, name, arity) {
    try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (e) { }
    try { Object.defineProperty(fn, 'length', { value: arity, configurable: true }); } catch (e) { }
    nativeSources.set(fn, `function ${name}() { [native code] }`);
    if (toStringPatched) return;
    toStringPatched = true;
    const originalToString = Function.prototype.toString;
    const patchedToString = new Proxy(originalToString, {
        apply(target, thisArg, args) {
            const fake = nativeSources.get(args[0]);
            return fake !== undefined ? fake : Reflect.apply(target, thisArg, args);
        }
    });
    nativeSources.set(patchedToString, 'function toString() { [native code] }');
    Function.prototype.toString = patchedToString;
}
```

作用：减少包装函数在 `name`、`length`、`toString()` 这些可观测面上的差异；本次实验证明该处理与播放恢复相关，但不能据此确定播放器的具体检测实现。

三个钩子统一套用（参数个数沿用原生函数自身的 `length`）：

```js
disguiseAsNative(patchedOpen, 'open', originalOpen.length);
disguiseAsNative(patchedFetch, 'fetch', originalFetch.length);
disguiseAsNative(patchedUpdate, 'update', originalUpdate.length);
```

### 4.2 增加不依赖 EME 的第二条 key 采集路径

新播放器的 license 响应体是**明文 JSON（JWK）**（实测 1605 字节，含 4 个 key）。因此在 `fetch` 钩子里对 `/license` 响应做一次 clone 读取，直接喂给原有解析逻辑：

```js
const pending = originalFetch.apply(this, arguments);
if (url && url.indexOf('/license') >= 0) {
    pending.then((resp) => {
        resp.clone().arrayBuffer().then((buf) => {
            log.info('[DMM Helper - Injected] 🔑 license response captured, size:', buf.byteLength);
            processKey(buf);
        });
    });
}
return pending;
```

好处：即使将来新播放器不再调用 `MediaKeySession.prototype.update`，key 依然能拿到；这条路径完全不触碰 EME 接口，天然规避检测。

### 4.3 构建

```bash
bun run build   # tsc -b && vite build，public/injected.js 会被复制到 dist/injected.js
```

> 注意：以 unpacked 方式加载时，改完必须到 `brave://extensions` 点一次「重新加载」，否则浏览器仍跑旧脚本。

---

## 5. 修复效果

### 5.1 A/B 对照（同一部片、同一出口、同一浏览器）

| 版本 | 播放 | 错误码 |
|---|---|---|
| 原版（未伪装） | ❌ | `DIG-MLIC-400` |
| 伪装 native（`stealth` 实验版） | ✅ | 无 |
| 伪装 native + license 采集（正式构建） | ✅ | 无 |
| 关闭扩展（基线） | ✅ | 无 |

### 5.2 实测控制台证据（正式构建，用户实际环境）

```text
[DMM Helper - Injected] ✅ All interceptors installed
[DMM Helper - Injected] 🎯 MPD detected: https://str.dmm.com/fanza_ppv/st3.0:.../-/manifest.mpd
[DMM Helper - Injected] 🔑 MediaKeySession.update called
[DMM Helper - Injected] 🔑 Processing key data, size: 325
[DMM Helper - Injected] Keys detected, count: 4
[DMM Helper - Injected] 🔑 license response captured, size: 1605
[DMM Helper - Injected] 🔑 Processing key data, size: 1605
[DMM Helper - Injected] Keys detected, count: 4
[DMM Helper - Injected] ✅ Keys timeout, recording Keys
[DMM Helper - Content] 📨 Received sessions update: 1 sessions
```

要点：

1. `update` 钩子**仍然被正常调用**（说明伪装没有破坏 EME 调用链），但不再触发 400；
2. 两条采集路径都解析出了包含 **4 个 JSON key 对象**：EME 路径（325 字节 JSON）+ license 响应路径（1605 字节 JSON）；这证明了捕获路径都能解析数据，但不单独证明两组对象完全相同或每个 key 都能用于解密；
3. 全程无 `DIG-MLIC-400` / `DIG-SHAKA-*`，播放正常。

### 5.3 已知限制与后续可优化项

| 项 | 说明 | 建议 |
|---|---|---|
| 重复采集 | `update` 与 license 响应可能各解析一次同一批 key；目前靠 300ms 去抖合并成 1 个 session | 如需优化，应按规范化后的 key 集合做短时去重，并先用真实响应验证 |
| EME 钩子是否必需 | 实测说明 license 响应已足够拿到明文 key | 后续可考虑把 license 路径设为主路径、`update` 仅兜底，进一步降低被检测面 |
| 区域限制 | 非日本出口时清单 404（`DIG-SHAKA-1001`），与扩展无关 | 文档里明确提示需要日本网络 |
| VR 作品 | 浏览器无法播放，必须用 DMM VR 播放器 | 已属既有行为，无需处理 |
| 旧副本 | `src/content/injected.ts` 是未被 manifest 使用的旧副本 | 建议删除或同步，避免误导 |

---

## 6. 维护者自测步骤

1. `brave://extensions` → 对本扩展点「重新加载」
2. 确认日本出口网络
3. 打开任意已购非 VR 视频，应正常播放
4. F12 控制台应出现：`🎯 MPD detected` → `🔑 MediaKeySession.update called` → `Keys detected, count: N`，以及 `🔑 license response captured, size: N`
5. 点扩展图标，弹窗中应能看到 KID / KEY（16 字节十六进制）
6. 反向验证：把 `disguiseAsNative` 的三处调用注释掉后重新加载，应重新复现 `DIG-MLIC-400`

---

## 7. 给 issue 的结论性回复（可直接使用）

> 本次对照实验显示：2026-12-03/04 上线的**新播放器（video.dmm.co.jp + shaka 4.16 + mlic 插件）与 `MediaKeySession.prototype.update` 包装存在不兼容交互**。在测试中，包装版本伴随 `DIG-MLIC-400`，而增加函数外观伪装后播放恢复；具体检测属性和服务端判定机制尚未被单独证明。
>
> 修复：减少包装函数在 `name`/`length`/`toString()` 上的可观测差异，并额外从 license 响应体采集 key。已在 Brave + 日本网络下实测：播放正常，捕获路径解析出包含 4 个 JSON key 对象。
>
> 另外提醒：测试中另一网络出口出现 `DIG-SHAKA-1001` + 清单 404；这说明网络/区域条件会影响结果，但不能把该单次结果概括为所有非日本 IP 的固定行为。

---

## 附录：证据来源

- DMM 前端构建号：`pc-20261204111001-3f80a5e`（`20261204111001` = 2026-12-04 11:10:01 JST）
- 播放器：`eccd5f40-…js`（shaka 4.16）
- mlic 插件：`5532-5e1489e9832b9f67-…js`（模块 17044；含 `mlic.dmm.co.jp`、license URL 映射、`Error.prototype.mlic` 错误解码）
- 错误码映射代码：`DIG-MLIC-${e.mlic.code}` / `DIG-SHAKA-${e.code}`
- 实测环境：Brave 158.1.100.62 + unpacked `dist`，日本出口；对照组：新加坡出口（复现 `DIG-SHAKA-1001` + 清单 404）
