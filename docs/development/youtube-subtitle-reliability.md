# YouTube 字幕播放、上下文与本地识别

- 默认跟随播放器的 CC 状态；明确关闭 CC 或进入广告时不启动新的字幕翻译，并取消在途任务。播放器菜单可选择「独立字幕（仅当前视频）」，仅在取得可靠的时间轴后按播放时钟显示。换片恢复跟随 CC。
- 字幕状态区分等待、CC 关闭、无轨、读取失败和限流。遇到字幕轨 HTTP 429 不反复拉取该轨，已有播放器字幕仍可正常翻译。手动重新加载页面才开始新的会话。
- AI 翻译按时间轴 cue 找相邻台词；缓存、预取、全屏与导出不将同文不同语境当作同一句。普通机翻仍复用相同原文。没有引入额外的批量 AI 接口。
- 无轨点播在当前视频存在可验证证据、浏览器支持普通播放音频采集时，才显示本地 Whisper 入口。需逐次明确确认，不自动采集，不使用麦克风、标签页录制或外部转写。字幕翻译仍使用用户选定的翻译服务。播放采集会滞后，可停止后回看已生成的片段；不支持实时直播 ASR。拖动、换片、出现原生轨或插播广告会使不再符合条件的采集停止。

## 验证

- 单元测试：`tests/youtubePlaybackState.test.ts`、`tests/youtubeNoCaption.test.ts`、`tests/readingMemory.test.ts`。
- 挂载回归：`tests/videoSubtitleTrackPriorityRuntime.test.ts` 覆盖用户确认和晚到原生轨。
- Chrome 扩展模拟播放器：构建后运行 `scripts/run-youtube-subtitle-sync-test.cjs --suite playback-state`，按现有脚本指定 Chromium、FFmpeg 和 Playwright。用同一视频重复验证原生 CC 关闭/打开、独立模式，以及广告段中止。
- 真人工字幕、自动字幕、Shorts 快切、直播滚动字幕和不同浏览器仍需单独验证；模拟播放器不能替代真实 YouTube 站点测试。
