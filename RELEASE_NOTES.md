# MarginFit 0.1.22: Zotero 11 support

Open a PDF on Zotero 11 and your restored reading line stays in place even if the toolbar finishes resizing after the first fit. If Zotero later reduces the reader height while a spread is in Fit Height, the bottom lines remain visible instead of being clipped. User pan and manual zoom still take precedence. This also fixes a stale-window error seen when switching readers in Zotero 9. The existing 9.0 minimum stays in place; the upper limit is now 11.0.x. Width/Height, navigation and margin-detection preferences carry over. Your PDFs and on-disk cache format are unchanged.

本版支持 Zotero 9.0–11.0.x。Zotero 11 首次适合宽度后，即使工具栏稍后改变高度，也不会再把刚恢复的阅读位置轻微上下挪动；你主动滚动、翻页或缩放时，以你的操作为准。在“适合高度”下，如果工具栏稍后挤掉一行空间，插件会重新适配，避免遮住正文底端。另修复 Zotero 9 关闭独立窗口后切换阅读器可能出现的错误。保留原有偏好，不改原 PDF 或缓存格式。

See the [native test record](tests/release-evidence.json) for the exact Linux clients, PDFs and test limitations. Current Windows/macOS builds were not tested in this release pass.

XPI SHA-256: `e9d275fd8734273c5c570118e9c48fe71e3213f932d1c922df51189c7725af0f`.
