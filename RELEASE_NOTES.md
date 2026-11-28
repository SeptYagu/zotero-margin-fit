# MarginFit v0.1.20

- **Smoother layout switches.** The current page or spread is fitted when the new layout appears. Background results are available for the next fit and leave the displayed spread in place.
- **Faster fitting on uncached pages.** The visible page can enter the detector queue while background work waits for scrolling to settle. Background indexing also handles windows with no focused PDF.
- **Consistent fitting after reopening.** The cache keeps the full content bounds for Fit Height and an optional horizontal override for Fit Width. Older cached pages remain usable. Fit Height uses the full paper width on older cache entries to keep folios visible, which may give a smaller zoom in narrow panes.
- **Less work during normal reading.** Removed unused prediction code and moved per-event tracing to opt-in diagnostics.

**Compatibility** Zotero 10.0.5–10.0.x. This release was tested in isolated profiles on Windows with Zotero 10.0.8.
