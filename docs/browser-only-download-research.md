# 浏览器内完成 DMM 加密 DASH 下载的可行性研究

日期：2026-12-05

## 结论

技术上存在浏览器内完成的路径，但不是调用一个现成浏览器 API 就能把当前播放器中的视频“另存为”。对于本项目当前捕获到的 MPD、ClearKey 数据和分离的 DASH 音视频流，需要在扩展或网页内另外实现：MPD 解析、分段下载、CENC 解密、音视频样本处理、Matroska/MP4 封装，以及用户授权的文件写入。

推荐当前项目继续生成并运行 N_m3u8DL-RE 命令。浏览器内方案可以作为一个独立的大功能研究，但不应被视为当前命令复制功能的简单替代。

## 官方资料确认的边界

### 1. EME 是播放接口，不是媒体导出接口

W3C Encrypted Media Extensions 说明，EME 为 HTMLMediaElement 提供加密内容播放 API，支持从 Clear Key 到更高价值视频；许可证和密钥交换由应用控制。规范定义的是发现、选择和交互的通用播放接口，并不定义一个 DRM 系统或“导出已解密文件”的接口。Clear Key 是要求浏览器实现的共同基线。

来源：

- W3C Encrypted Media Extensions：<https://w3c.github.io/encrypted-media/>
- MDN MediaKeys：<https://developer.mozilla.org/en-US/docs/Web/API/MediaKeys>

MDN 将 MediaKeys 描述为供关联 HTMLMediaElement 播放解密媒体的一组密钥；MediaKeys.createSession() 返回用于和 CDM 交换消息的 MediaKeySession。这个模型说明：浏览器 CDM 负责播放解密链路，网页并没有一个标准 API 可以请求 CDM 返回完整解密后的音视频字节流。

因此，本项目目前捕获到的 keys 只能作为“自行实现解密器”的输入，不能直接要求 EME 把原视频写成文件。

### 2. 浏览器可以下载和保存字节，但这不等于能处理加密 DASH

Chrome 的 File System Access API 提供 showSaveFilePicker() 等能力，让用户选择保存位置并获得可写文件句柄；该 API 要求安全上下文和用户交互。扩展也可以使用 Chrome downloads API 触发下载。

来源：

- Chrome File System Access：<https://developer.chrome.com/docs/capabilities/web-apis/file-system-access>
- MDN showSaveFilePicker：<https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker>
- Chrome Extensions downloads API：<https://developer.chrome.com/docs/extensions/reference/api/downloads>

这些 API 解决的是“把已经准备好的 Blob/字节写到用户文件”的问题，不负责：

- 解析 MPD 的 AdaptationSet、Representation、SegmentTemplate 或 SegmentTimeline；
- 处理 DASH 分段和初始化段；
- 执行 CENC 的 AES-CTR/CBCS 解密和 subsample encryption；
- 将 VP9 样本和 AAC 样本封装成可播放的 MKV 或 MP4。

### 3. MSE 和 WebCodecs 也不是通用封装器

Media Source Extensions 用于把媒体数据分段追加到 SourceBuffer，以便 HTMLMediaElement 播放。它是播放输入路径，不是把播放结果写成文件的标准封装 API。

WebCodecs 提供对音视频编解码器的底层访问，可以处理 VideoFrame、AudioData 和编码器/解码器队列，但它没有替项目完成 MPD、CENC、Matroska 或 ISO-BMFF 的完整封装。若从解密后的样本重新生成文件，仍需要自己实现或引入 WASM/JavaScript muxer。

来源：

- W3C Media Source Extensions：<https://w3c.github.io/media-source/>
- W3C WebCodecs：<https://w3c.github.io/webcodecs/>

## 对本项目的直接影响

当前扩展已经具备：

- 页面上下文中的 MPD 发现；
- ClearKey 数据捕获；
- Popup 中展示 MPD、keys 和清晰度；
- 生成带解密参数和自动混流参数的 N_m3u8DL-RE 命令。

当前扩展还没有：

- MPD 解析器；
- DASH 分段调度和重试逻辑；
- CENC/WebM 相关的浏览器内解密器；
- VP9 + AAC 的 Matroska 封装器；
- 大文件流式写盘、暂停/恢复、磁盘空间和错误处理；
- 针对媒体 CDN、Range 请求、CORS 和签名 URL 过期的处理。

当前 manifest 的页面权限也只覆盖 DMM 域名；如果 MPD 或媒体分段位于不同的 CDN origin，还需要额外处理扩展 host permissions、请求头和 CORS 限制。扩展权限模型参考：<https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions>。

## 三种实现路线

### 路线 A：纯浏览器 DASH 下载器（可行，但工作量大）

大致流程：

1. 解析 MPD 并选择目标视频/音频 Representation。
2. 下载初始化段和所有媒体段。
3. 使用捕获到的 ClearKey 自行完成 CENC 解密。
4. 解析解密后的 VP9/AAC 样本。
5. 使用 JavaScript 或 WASM Matroska muxer 写成 MKV。
6. 通过 File System Access API 流式保存。

这条路线可以避免本地终端，但它实际上是在扩展中重写下载器的一大部分。需要处理大文件内存、网络重试、签名 URL 过期、不同加密方案和容器边界，风险最高。

### 路线 B：MediaRecorder 重新录制（不推荐）

可以尝试把播放结果录制成 WebM/MP4，但它通常是实时录制而不是原始分段下载，可能改变编码、画质、时间戳和音视频同步；受保护媒体是否允许被录制也取决于浏览器实现。它不能保证得到原始 VP9/AAC 文件，也不能保证后台稳定下载长视频。

### 路线 C：保留本地下载器（当前推荐）

继续使用 N_m3u8DL-RE 负责 MPD、分段、解密和混流，扩展只负责捕获会话信息并生成安全命令。该路线已经有实际的 VP9 + AAC 合并验证，新增工作主要是保证 FFmpeg 可发现和命令参数正确。

N_m3u8DL-RE 官方仓库：<https://github.com/nilaoda/N_m3u8DL-RE>

## 关于 VP9 + AAC 和 MKV

当前素材是 VP9 视频和 AAC 音频。浏览器内方案若要保持原始编码，至少需要一个能正确处理这两种样本并写出 Matroska 的 muxer。浏览器标准 API 没有直接提供这个功能；MSE/WebCodecs 不能替代 Matroska 封装器。

因此，“浏览器内保存”并不意味着“直接保存播放器已经播放的内容”。若改用重新编码或 MediaRecorder，输出格式和画质会变成另一种产品行为，需要单独定义验收标准。

## 推荐决策

当前不建议把项目改成浏览器内下载器。建议保留现有流程，并把以下事项作为后续独立项目：

- 先用不含真实账号和密钥的公开 DASH/CENC fixture 验证分段、解密和封装链路；
- 先实现小文件、单 Representation、固定 CENC 模式的原型；
- 用断言验证输出容器包含一条 VP9 视频轨和一条 AAC 音频轨；
- 再评估 WASM 体积、内存、长视频稳定性和浏览器兼容性；
- 最后再决定是否把它集成到扩展 Popup。

## 研究限制

本报告没有读取或保存真实账号、真实签名 URL、真实密钥或真实媒体分段，也没有尝试绕过浏览器的 DRM/CDM 安全边界。结论基于上述 W3C、MDN、Chrome 官方文档和 N_m3u8DL-RE 官方仓库；具体 DMM CDN 的请求头、分段加密变体和许可条件仍需使用脱敏 fixture 单独验证。
