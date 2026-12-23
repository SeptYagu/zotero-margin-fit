# MarginFit 0.1.22: Zotero 11 support

Open a PDF on Zotero 11 and your restored reading line stays in place even if the toolbar finishes resizing after the first fit. This also fixes a stale-window error seen when switching readers in Zotero 9. The existing 9.0 minimum stays in place; the upper limit is now 11.0.x. Width/Height, navigation and margin-detection preferences carry over. Your PDFs and on-disk cache format are unchanged.

本版支持 Zotero 9.0–11.0.x。Zotero 11 首次适合宽度后，即使工具栏稍后改变高度，也不会再把刚恢复的阅读位置轻微上下挪动；你主动滚动、翻页或缩放时，以你的操作为准。另修复 Zotero 9 关闭独立窗口后切换阅读器可能出现的错误。保留原有偏好，不改原 PDF 或缓存格式。

See the [native test record](tests/release-evidence.json) for the exact Linux clients, PDFs and test limitations. Current Windows/macOS builds were not tested in this release pass.

XPI SHA-256: `b935dc0704b36ecceb0984563b9f6e1a4d80cbd33ee980cb4a9059a859c79236`.
