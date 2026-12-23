/* global MarginFitCore */
"use strict";
var MarginFitRuntime = (() => {
  const C = MarginFitCore;
  const ID = "marginfit@septyagu.local";
  const PREF = "extensions.marginfit.enabled";
  const MODE = "extensions.marginfit.mode";
  // Awaiting a content-compartment Promise can reintroduce Firefox Xray wrappers.
  const unwrap = value => value?.wrappedJSObject || value;
  const alive = value => !!value && (typeof Components === "undefined" || !Components.utils.isDeadWrapper(value));
  function into(win, values) {
    // Native JS methods in the content compartment cannot read chrome-realm expandos.
    const object = unwrap(new (unwrap(win).Object)());
    for (const [key,value] of Object.entries(values)) object[key] = value;
    return object;
  }
  class Controller {
    constructor(view, session, host) {
      this.view = view; this.session = session; this.host = host;
      this.app = view._iframeWindow.PDFViewerApplication;
      this.document = this.app.pdfDocument;
      this.viewer = this.app.pdfViewer;
      this.win = view._iframeWindow;
      this.container = this.viewer.container;
      this.mode = host.mode(); this.anchor = this.viewer.currentScale;
      this.epoch = 0; this.lastInput = host.now(); this.lastPage = this.viewer.currentPageNumber;
      this.readingDirection = 1;
      this.closed = false; this.muted = false; this.manual = false;
      // A user's movement within a page is authoritative until they leave it.
      // This is independent of manual zoom, which existing code already tracks.
      this.userHeldPage = null;
      this.bamboo = null; // Width-only temporary horizontal consensus; never persisted.
      this.appliedEpoch = -1; this.restores = []; this.listeners = [];
      this.spreadFitEpoch = -1;
      this.prefetchedEpoch = -1; this.refiningEpoch = null;
      this.inputFlushTimer = null;
      this.pendingSpread = null;
      this.session.setEnabled(host.enabled());
      this.metrics = { writes: host.diagnostics ? [] : null, fallback: 0 };
      const width = view.zoomPageWidth, height = view.zoomPageHeight, stats = view._onChangeViewStats;
      this.restores.push(C.hook(view, "zoomPageWidth", () => {
        if (!host.enabled()) { this.mode="width"; host.setMode("width"); return width.call(view); }
        return this.toggleMode("width");
      }));
      this.restores.push(C.hook(view, "zoomPageHeight", () => {
        if (!host.enabled()) { this.mode = "height"; host.setMode("height"); return height.call(view); }
        return this.toggleMode("height");
      }));
      this.restores.push(C.hook(view, "_onChangeViewStats", data => stats.call(view,
        host.enabled() ? into(this.win,{ ...data, canZoomReset: true }) : data)));
      const setSpreadMode = view.setSpreadMode;
      if (typeof setSpreadMode === "function")
        this.restores.push(C.hook(view, "setSpreadMode", spread =>
          this.changeSpread(spread, () => setSpreadMode.call(view, spread))));
      // Handle explicit Zotero page commands at their source, without a second
      // post-navigation recenter. Width Fit retains the native navigation path.
      for (const [name, direction] of [["navigateToNextPage",1],["navigateToPreviousPage",-1]]) {
        const native = view[name];
        if (typeof native !== "function") continue;
        this.restores.push(C.hook(view,name,(...args) => {
          if (this.closed || this.mode !== "height" ||
              typeof view._onManualNavigation !== "function") return native.apply(view,args);
          const from=this.page();
          const target=C.spreadStep(from,this.session.count,this.viewer.spreadMode,direction);
          if (target===from) return native.apply(view,args);
          view._onManualNavigation();
          const move=this.host.enabled() ? this.snapToContent(target,from) : this.snapToPage(target,from);
          move.catch(error=>this.failure(error));
        }));
      }
      this.listen(this.container, "scroll", () => {
        // An opening-height correction may be delivered after the mute period.
        const ours=this.openingScrollTop;
        this.openingScrollTop=null;
        if (ours!=null && Math.abs(this.container.scrollTop-ours)<=0.5) return;
        // PDF.js may dispatch its own fitted position after the mute interval.
        // Only an exact landing in the same spread counts as our write. Real
        // wheel, touch and pointer activity clears this token independently.
        const f=this.heightViewportFit;
        if (f && this.mode==="height" && this.viewer.currentScale===f.zoom &&
            (this.viewer.spreadMode||0)===f.spread &&
            C.spreadStart(this.viewer.currentPageNumber,f.spread)===f.page &&
            Math.abs(this.container.scrollTop-f.top)<=0.5 &&
            Math.abs(this.container.scrollLeft-f.left)<=0.5) return;
        if (!this.muted) this.input(true);
      });
      this.listen(this.container, "wheel", () => this.input(true), { passive: true });
      this.listen(this.container, "touchmove", () => this.input(true), { passive: true });
      this.listen(this.win, "pointerdown", () => { this.dragging = true; this.heightViewportFit=null; this.input(); }, true);
      this.listen(this.win, "pointerup", () => { this.dragging = false; this.arm(); }, true);
      this.listen(this.win, "pointercancel", () => { this.dragging = false; this.arm(); }, true);
      const handleKey=event => {
        // Physical-page navigation belongs to Fit Height, not Detect Margins.
        if (this.mode === "height" &&
            (event.key === "PageDown" || event.key === "PageUp") &&
            !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey &&
            !event.target?.closest?.("input,textarea,select,[contenteditable='true'],[role='textbox'],.annotationEditorLayer")) {
          event.preventDefault();
          event.stopImmediatePropagation?.();
          const from=this.page();
          const p=C.spreadStep(from,this.session.count,this.viewer.spreadMode,
            event.key === "PageDown" ? 1 : -1);
          if(p!==from) {
            const move=this.host.enabled() ? this.snapToContent(p,from) : this.snapToPage(p,from);
            move.catch(error=>this.failure(error));
          }
          return;
        }
        if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", " "].includes(event.key)) this.input(true);
      };
      this.listen(this.win,"keydown",handleKey,true);
      // Firefox/Zotero dispatches real PageDown/PageUp to the containing Chrome
      // window, not to the PDF iframe. Native Arrow keys reach the iframe.
      // Only the selected reader may intercept top-level page keys.
      const reader=host.Zotero?.Reader?._readers?.find(r=>
        r._internalReader?._primaryView===view);
      if(reader?._window && reader._window!==this.win){
        this.listen(reader._window,"keydown",event=>{
          if(event.key!=="PageDown" && event.key!=="PageUp")return;
          if(host.activeReader?.()!==reader || !this.win.document?.hasFocus?.())return;
          handleKey(event);
        },true);
      }
      this.bus("scalechanging", () => {
        if (this.muted) return;
        this.anchor = this.viewer.currentScale;
        this.manual = true; this.epoch++; this.cancelTimer();
      });
      this.bus("rotationchanging", () => { this.manual = false; this.input(); });
      this.bus("pagechanging", () => { if (!this.muted) this.input(); });
      this.bus("spreadmodechanged", () => {
        if (this.mode === "height")
          this.lastPage = C.spreadStart(this.viewer.currentPageNumber, this.viewer.spreadMode);
        this.host.updateButtons?.();
      });
      if (this.win.ResizeObserver) {
        this.size = [this.container.clientWidth,this.container.clientHeight];
        this.resize = new this.win.ResizeObserver(() => {
          const size = [this.container.clientWidth,this.container.clientHeight];
          if (size.every((value,i) => value === this.size[i])) return;
          const previousHeight=this.size[1],heightChanged=size[1]!==previousHeight;
          this.size = size;
          if (size[1]<previousHeight-1 && this.refitClippedHeight()) return;
          if (heightChanged && this.openingAnchor) this.settleOpeningAnchor();
          if (this.muted) return;
          this.anchor = this.viewer.currentScale;
          this.manual = false; this.input();
        });
        this.resize.observe(this.container);
      }
      if (host.enabled() && this.mode !== "off") this.ensureContinuous();
      this.view._updateViewStats();
      this.listen(this.win,"unload",() => this.close(true));
      this.begin();
    }
    listen(object, type, fn, options) {
      object.addEventListener(type, fn, options);
      this.listeners.push(() => object.removeEventListener(type, fn, options));
    }
    bus(type, fn) {
      this.app.eventBus.on(type, fn);
      this.listeners.push(() => this.app.eventBus.off(type, fn));
    }
    cancelTimer() { this.host.clearTimeout(this.timer); this.timer = null; }
    async changeSpread(spread, commit) {
      const mode = this.mode;
      this.pendingSpread = null;
      if (!this.host.enabled() || mode === "off") return commit();
      if (spread === this.viewer.spreadMode) return;

      const pending = { spread };
      this.pendingSpread = pending;
      const valid = () => !this.closed && this.pendingSpread === pending &&
        this.mode === mode && this.host.enabled();
      try {
        // Prepare both visible sheets while PDF.js is still showing the old layout.
        this.session.allowExplicitRequest?.();
        while (valid()) {
          const current = this.viewer.currentPageNumber;
          const page = mode === "height" ? C.spreadStart(current, spread) : current;
          const rotation = this.viewer.getPageView(page-1).viewport.rotation;
          const record = await this.session.visible(page, rotation, valid);
          if (!record || !valid()) return;
          if (mode === "height" && spread && page < this.session.count && C.spreadStart(page+1, spread) === page) {
            await this.session.visible(page+1, this.viewer.getPageView(page).viewport.rotation, valid);
            if (!valid()) return;
          }
          // A page turn during detection supersedes the prepared page.
          if (this.viewer.currentPageNumber !== current ||
              this.viewer.getPageView(page-1).viewport.rotation !== rotation) continue;
          await this.fitPage(page, { record, commit });
          return;
        }
      } catch (error) { this.failure(error); }
      finally { if (this.pendingSpread === pending) this.pendingSpread = null; }
    }
    ensureContinuous() {
      // Older versions switched PDF.js into one-page PAGE mode. Its scrollbar
      // cannot address the rest of the PDF; content-height fitting must keep
      // the native multi-page document, keyboard and scrolling behavior.
      if (this.viewer?.scrollMode === 3) this.viewer.scrollMode = 0;
    }
    page() {
      if (this.closed || !alive(this.container)) return this.lastPage;
      const root = this.container.getBoundingClientRect();
      const visible = [];
      // Native visible-page calculation avoids an O(book length) DOM walk.
      const entries = this.viewer._getVisiblePages?.().views || [];
      for (const { id, view } of entries) {
        const r = view.div.getBoundingClientRect();
        const w = Math.max(0, Math.min(r.right,root.right)-Math.max(r.left,root.left));
        const h = Math.max(0, Math.min(r.bottom,root.bottom)-Math.max(r.top,root.top));
        if (w*h) visible.push({ id, area: w*h });
      }
      const p=C.primaryPage(visible, this.lastPage, this.viewer.currentPageNumber);
      return this.mode==="height" ? C.spreadStart(p,this.viewer.spreadMode) : p;
    }
    // Width Fit changes pages only after the previous page's actual content
    // has left the viewport. PDF page margins are not a reading boundary.
    widthPage() {
      const root=this.container.getBoundingClientRect();
      const bounds=n=>{
        if(n<1 || n>this.session.count)return null;
        const page=this.viewer.getPageView(n-1);
        const record=this.session.cache.get(n);
        if (!page?.div || record?.quality!=="reliable" ||
            record.rotation!==page.viewport.rotation)return null;
        const fitting=C.fitPageRecord(record,this.session.folioPattern,n);
        const box=C.safeBox(fitting.widthFitRaw || fitting.raw,record.width,record.height);
        const rect=page.div.getBoundingClientRect();
        return {top:rect.top+box[1]*page.viewport.scale,
          bottom:rect.top+box[3]*page.viewport.scale,
          pageTop:rect.top,pageBottom:rect.bottom};
      };
      const p=this.lastPage, old=bounds(p);
      if(!old)return this.page(); // no reliable cache: keep native fallback
      if(old.bottom<=root.top) {
        const next=bounds(p+1);
        if(next && next.top<root.bottom && next.bottom>root.top)return p+1;
      }
      if(old.top>=root.bottom) {
        const prev=bounds(p-1);
        if(prev && prev.bottom>root.top && prev.top<root.bottom)return p-1;
      }
      // Explicit jumps and scrolls over multiple pages still need a target.
      if(old.pageBottom<root.top || old.pageTop>root.bottom)return this.page();
      return p;
    }
    // The Zotero 11 reader may finish laying out a second toolbar long after
    // the first fitted spread was painted. A correctly fitted spread can then
    // lose its bottom lines without any scroll event. Refit from existing ink
    // bounds in the resize callback; never start a detector or override a pan.
    refitClippedHeight() {
      const f=this.heightViewportFit;
      if (!f || this.closed || this.mode!=="height" || !this.host.enabled() ||
          this.dragging || this.manual || this.userHeldPage!=null ||
          // A pending spread remains tracked during the 50ms scroll-echo
          // window. If its spread is already visibly committed, an actual
          // native resize must not be dropped during that window.
          (this.pendingSpread && this.pendingSpread.spread!==f.spread) ||
          this.viewer.currentScale!==f.zoom || (this.viewer.spreadMode||0)!==f.spread ||
          C.spreadStart(this.viewer.currentPageNumber,f.spread)!==f.page ||
          this.lastPage!==f.page) return false;
      const record=this.session.cache.get(f.page);
      if (!record) return false;
      const root=this.container.getBoundingClientRect(), ink=this.spreadContent(f.page,record);
      if (ink.top>=root.top-2 && ink.bottom<=root.top+this.container.clientHeight+2) return false;
      const token=++this.epoch;
      this.cancelTimer();
      this.apply(record,f.page,token,true,false,false,true).then(()=>{
        if (!this.closed && this.epoch===token) {
          this.appliedEpoch=token;
          this.spreadFitEpoch=token;
          this.arm();
        }
      }).catch(error=>this.failure(error));
      return true;
    }
    // PDF.js can finish laying out Zotero's toolbar after the first fit. A
    // changed reader height shifts the center even when scrollTop is identical.
    // Hold only the opening anchor, not subsequent navigation or a user's pan.
    settleOpeningAnchor() {
      const a = this.openingAnchor;
      if (!a) return;
      if (this.closed || this.dragging || this.manual || this.host.now()-a.at > 1200 ||
          this.viewer.currentPageNumber !== a.page || this.viewer.currentScale !== a.zoom ||
          Math.abs(this.container.scrollTop-a.top) > 1) {
        this.openingAnchor = null;
        return;
      }
      const root = this.container.getBoundingClientRect();
      const height = root.bottom-root.top;
      if (height === a.height) return; // a scrollbar-only notification
      this.openingAnchor = null;
      const page = this.viewer.getPageView(a.page-1);
      const offset = a.y*page.viewport.scale -
        ((root.top+root.bottom)/2-page.div.getBoundingClientRect().top);
      if (Math.abs(offset) >= 1) {
        this.container.scrollTop += offset;
        this.openingScrollTop=this.container.scrollTop;
      }
    }
    input(userMovement = false) {
      if (userMovement) { this.openingAnchor = null; this.heightViewportFit = null; }
      if (this.closed) return;
      // Do not infer a user override from pagechanging/resize/rotation events.
      // Genuine scroll, wheel, touch or navigation-key activity claims this page.
      if (userMovement && this.host.enabled()) this.userHeldPage = this.lastPage;
      this.muted = false;
      this.epoch++; this.lastInput = this.host.now();
      this.cancelTimer();
      // Wheel and native scroll events often describe the same movement. Invalidate
      // pending work immediately, but only inspect page geometry once per short window.
      if (!this.host.enabled()) return;
      // Fit OFF must still respect user activity: recognition/indexing is
      // controlled independently by Detect Margins, not by zoom-mode toggles.
      this.session.noteActivity?.(this.lastInput);
      if (this.mode === "off") return;
      // One inexpensive timer for a whole wheel/scroll burst. Avoid cancelling
      // and allocating a timer for every single input event.
      if (this.inputFlushTimer) return;
      const schedule = token => {
        this.inputFlushTimer = this.host.setTimeout(() => flush(token), 75);
      };
      const flush = token => {
        this.inputFlushTimer = null;
        if (this.closed || !this.host.enabled() || this.mode === "off") return;
        // Width: check content edges during a continuous scroll burst.
        // Height: keep the existing quiet-window debounce before snapping.
        if (this.mode === "height" && token !== this.epoch) {
          schedule(this.epoch);
          return;
        }
        const p = this.mode === "width" ? this.widthPage() : this.page();
        if (p !== this.lastPage) {
          if (this.mode === "height") {
            // User crossed into another page: one content-centered landing.
            // Within a page, retain all native scrolling and arrow-key movement.
            this.snapToContent(p).catch(error => this.failure(error));
            return;
          }
          this.readingDirection = p > this.lastPage ? 1 : -1;
          this.manual = false;
          this.userHeldPage = null;
          this.session.visit(p, this.viewer.getPageView(p-1).viewport.rotation);
          if (this.mode === "width" && this.host.enabled()) {
            const token=this.epoch;
            // This is not ordinary in-page scrolling: the PDF page changed.
            // Recompute horizontal position once; later user movements cancel it.
            this.alignWidthPage(p,token).catch(error=>this.failure(error));
          }
        }
        this.lastPage = p;
        this.host.indexer?.onNavigation(this,p);
        this.arm();
      };
      schedule(this.epoch);
    }
    async alignWidthPage(p,token) {
      // Read hot geometry first (no new raster job on cached pages), and honor
      // input epochs: if the user already moved this page, leave it untouched.
      const rotation=this.viewer.getPageView(p-1).viewport.rotation;
      const record=await this.session.visible(p,rotation,()=>
        !this.closed && this.host.enabled() && token===this.epoch);
      if (!record || this.closed || token!==this.epoch || this.mode!=="width" ||
          this.userHeldPage===p || this.lastPage!==p)return;
      await this.apply(record,p,token,true,false,true);
      if(token===this.epoch)this.appliedEpoch=token;
    }
    async snapToPage(p,previous=this.lastPage) {
      // Detection OFF: step exactly one physical PDF page without analyzing ink.
      // Keep Zotero's original page-height fit and the full continuous scrollbar.
      if (this.closed || this.host.enabled() || this.mode !== "height") return;
      p=Math.max(1,Math.min(this.session.count,p));
      if (p===previous)return;
      this.readingDirection=p>previous?1:-1;
      const token=++this.epoch;
      this.cancelTimer();
      this.userHeldPage=null;this.manual=false;
      this.lastInput=this.host.now();this.lastPage=p;
      this.muted=true;
      try {
        this.viewer.currentPageNumber=p;
        // Restore native physical-page height fitting, even across mixed sizes.
        this.view.zoomPageHeight();
        await new Promise(resolve=>this.host.setTimeout(resolve,0));
        if(this.closed || token!==this.epoch || this.host.enabled())return;
        const page=this.viewer.getPageView(p-1);
        const rect=page.div.getBoundingClientRect(),root=this.container.getBoundingClientRect();
        const center=this.container.scrollTop + rect.top-root.top +
          rect.height/2 - this.container.clientHeight/2;
        this.container.scrollTop=Math.max(0,center);
        this.lastPage=p;
      } finally {if(token===this.epoch)this.muted=false;}
    }
    async snapToContent(p,previous=this.lastPage) {
      if (this.closed || !this.host.enabled() || this.mode !== "height") return;
      p=Math.max(1,Math.min(this.session.count,p));
      if (p === previous) return;
      this.readingDirection=p>previous?1:-1;
      const token=++this.epoch;
      this.cancelTimer();
      this.userHeldPage=null;this.manual=false;
      this.lastInput=this.host.now();
      this.lastPage=p;
      const rotation=this.viewer.getPageView(p-1).viewport.rotation;
      this.session.visit(p,rotation);
      this.host.indexer?.onNavigation(this,p);
      // Cached pages land immediately. Uncached ones use the existing single
      // foreground detector, never a second render or custom page view.
      const record=await this.session.visible(p,rotation,()=>
        !this.closed && this.host.enabled() && token===this.epoch);
      if (record && token===this.epoch && this.mode==="height") {
        await this.apply(record,p,token,true,false,true);
        this.appliedEpoch=token;
      }
      if (token===this.epoch) this.arm();
    }
    arm() {
      this.cancelTimer();
      if (!this.closed && this.host.enabled() && this.mode !== "off" && !this.manual)
        this.timer = this.host.setTimeout(() => this.refine(), C.IDLE_MS);
    }
    stable(token, p) {
      return !this.closed && this.host.enabled() && this.mode !== "off" &&
        !this.dragging && !this.manual &&
        alive(this.app) && alive(this.view) && alive(this.container) &&
        this.document === this.app.pdfDocument &&
        this.epoch === token && (this.mode === "width" ? this.lastPage === p : this.page() === p) &&
        this.host.now()-this.lastInput >= C.IDLE_MS;
    }
    async begin() {
      if (this.closed || !this.host.enabled() || this.mode === "off") return;
      const token = this.epoch, p = this.page();
      try {
        const rotation = this.viewer.getPageView(p-1).viewport.rotation;
        this.session.visit(p, rotation);
        // First visible fit uses its exact page bounds; distant L1 samples must
        // not delay it or cause an early prediction followed by a zoom jump.
        const r = await this.session.visible(p, rotation,
          () => !this.closed && this.host.enabled() && this.document === this.app.pdfDocument);
        if (r && !this.closed && this.host.enabled() && token === this.epoch &&
            !this.dragging && !this.manual && this.page() === p) {
          if (r.quality === "fallback") this.fallback(r.reason);
          if (r.quality === "reliable" || this.mode === "height")
            await this.apply(r, p, token, false, true);
        }
        if (this.host.now()-this.lastInput >= C.IDLE_MS) this.refine();
        else this.arm();
      } catch (error) { this.failure(error); }
    }
    async refine() {
      if (this.mode === "off") return;
      const token = this.epoch, p = this.mode === "width" ? this.lastPage : this.page();
      if (!this.stable(token, p) || this.prefetchedEpoch === token || this.refiningEpoch === token) {
        if (this.dragging) this.arm(); return;
      }
      this.refiningEpoch = token;
      this.lastPage = p;
      const rotation = this.viewer.getPageView(p-1).viewport.rotation;
      this.session.visit(p, rotation);
      try {
        await this.session.local(p, rotation, () => this.stable(token, p), async (record, afterL1 = false) => {
          if (!this.stable(token,p)) return;
          // Cache refinements after a spread change are for the next fit.
          if (this.spreadFitEpoch === token) return;
          if (afterL1) {
            // After the background model is ready, only a newly verified folio
            // exclusion may justify one further automatic Width Fit. This still
            // respects the existing zoom dead zone and manual page-position hold.
            if (this.mode !== "width" || !C.fitPageRecord(record,this.session.folioPattern,p).folioExcluded)
              return;
          } else if (this.appliedEpoch === token) return;
          this.appliedEpoch = token;
          if (record.quality !== "reliable") {
            this.fallback(record.reason);
            if (this.mode !== "height") return;
          }
          await this.apply(record, p, token);
        }, this.readingDirection);
        if (this.stable(token,p)) {
          this.prefetchedEpoch = token;
          this.host.indexer?.focus(this);
        }
      } catch (error) { this.failure(error); }
      finally { if (this.refiningEpoch === token) this.refiningEpoch = null; }
    }
    suspendMode() {
      // Preserve PDF zoom/scroll position; cancel any pending automatic fit.
      this.epoch++; this.cancelTimer();
      this.pendingSpread = null;
      this.userHeldPage=null; this.bamboo=null; this.manual=false;
      this.host.indexer?.stop(this);
    }
    syncMode() {
      const mode=this.host.mode();
      if (mode === this.mode) return;
      this.mode=mode;
      this.suspendMode();
      // A mode change made in another reader updates this reader's preference,
      // but must not zoom an inactive/split pane behind the user's back.
      // Its next explicit fit or navigation will apply the selected mode.
    }
    toggleMode(mode) {
      if (this.mode !== mode) {
        // Disabled margin recognition uses Zotero's original fit command.
        if (!this.host.enabled()) {
          return this.view[mode==="width"?"zoomPageWidth":"zoomPageHeight"]();
        }
        return this.request(mode);
      }
      this.mode="off";
      this.suspendMode();
      this.host.setMode("off");
    }
    async request(mode) {
      this.mode = mode; this.host.setMode(mode);
      if (this.host.enabled()) this.ensureContinuous();
      // Let the explicit fit take precedence over background sampling.
      this.session.allowExplicitRequest?.();
      return this.fitPage(this.page());
    }
    async fitPage(p, layout = null) {
      // Explicit commands intentionally override the user's held position.
      this.userHeldPage = null;
      this.bamboo=null;
      this.manual = false; this.epoch++; this.cancelTimer();
      this.anchor = this.viewer.currentScale;
      const token = this.epoch;
      const valid = () => !this.closed && this.host.enabled() && token === this.epoch;
      try {
        const rotation = this.viewer.getPageView(p-1).viewport.rotation;
        this.session.visit(p, rotation);
        const record = layout ? layout.record : await this.session.visible(p, rotation, valid);
        if (!record || !valid()) return;
        if (layout) {
          this.host.clearTimeout(this.inputFlushTimer);
          this.inputFlushTimer = null;
          this.spreadFitEpoch = token;
          this.muted = true;
          layout.commit();
        }
        if (record.quality !== "reliable") this.fallback(record.reason);
        if (record.quality === "reliable" || this.mode === "height")
          await this.apply(record, p, token, true, false, false, !!layout);
        if (!valid()) return;
        this.appliedEpoch = token;
        this.arm();
      } catch (error) { this.failure(error); }
      finally { if (layout && token === this.epoch) this.muted = false; }
    }
    failure(error) {
      if (this.closed || /dead object/i.test(String(error))) this.close(true);
      else this.host.error(error);
    }
    fallback(reason) {
      this.metrics.fallback++;
      this.host.status(this.view, reason || "unreliable");
    }
    spreadContent(p, record) {
      // One cached ink rectangle per native PDF.js page; no additional detection.
      const mode=this.viewer.spreadMode || 0;
      const start=C.spreadStart(p,mode);
      const pages=[start];
      if (mode && start<this.session.count && C.spreadStart(start+1,mode)===start)
        pages.push(start+1);
      const edges=pages.map(n=>{
        const page=this.viewer.getPageView(n-1);
        const rect=page.div.getBoundingClientRect(), unit=page.viewport.scale;
        const saved=n===p ? record : this.session.cache.get(n);
        const reliable=saved?.quality==="reliable" && saved.rotation===page.viewport.rotation;
        const raw=reliable ? C.fitPageRecord(saved,this.session.folioPattern,n).raw :
          [0,0,page.viewport.width/unit,page.viewport.height/unit];
        const box=C.safeBox(raw,reliable?saved.width:raw[2],
          reliable?saved.height:raw[3],C.SAFETY,C.HEIGHT_SAFETY);
        return {left:rect.left+box[0]*unit,right:rect.left+box[2]*unit,
          top:rect.top+box[1]*unit,bottom:rect.top+box[3]*unit,rect};
      });
      return {left:Math.min(...edges.map(e=>e.left)),right:Math.max(...edges.map(e=>e.right)),
        top:Math.min(...edges.map(e=>e.top)),bottom:Math.max(...edges.map(e=>e.bottom)),
        gap:edges.length===2?Math.max(0,edges[1].rect.left-edges[0].rect.right):0};
    }
    paperLayoutWidth(scale) {
      // PDF.js native .page dimensions, .spread gap 10px, viewer padding 18px/side.
      // The widest full-paper spread (including other pages) sets scrollWidth.
      let widest=0,group=0,last=0;
      for (let n=1;n<=this.session.count;n++) {
        const start=C.spreadStart(n,this.viewer.spreadMode || 0);
        const page=this.viewer.getPageView(n-1);
        const width=page.viewport.width*scale/this.viewer.currentScale+2; // page borders
        if (start!==last) {
          widest=Math.max(widest,group);group=width;last=start;
        } else group+=10+width;
      }
      return Math.max(widest,group)+36;
    }
    // Fit Width: retain the reading position across consecutive compatible pages.
    // Use 12 PDF units of horizontal protection; never predict a future page.
    bambooTarget(p, fitting, page, root, scale, maxScroll, initialX, navigation) {
      const pad=this.host.bambooPad?.();
      if (!pad || this.mode!=="width" || this.viewer.spreadMode!==0) {
        this.bamboo=null;return {target:initialX,force:false};
      }
      const raw=fitting.widthFitRaw || fitting.raw;
      const pageX=this.container.scrollLeft+page.div.getBoundingClientRect().left-root.left;
      const left=pageX+Math.max(0,raw[0]-pad)*scale;
      const right=pageX+Math.min(fitting.width,raw[2]+pad)*scale;
      const range={lo:Math.max(0,right-this.container.clientWidth),
        hi:Math.min(maxScroll,left)};
      if (range.lo>range.hi+0.01) {
        this.bamboo=null;return {target:initialX,force:false};
      }
      const previous=this.bamboo;
      const compatible=!!(previous && navigation && p===previous.page+1 &&
        Math.abs(scale-previous.scale)<0.0001 &&
        this.container.clientWidth===previous.width &&
        Math.abs(maxScroll-previous.maxScroll)<0.01 &&
        previous.rotation===page.viewport.rotation);
      let lo=range.lo,hi=range.hi;
      if (compatible) {
        const jointLo=Math.max(lo,previous.lo),jointHi=Math.min(hi,previous.hi);
        if (jointLo<=jointHi+0.01) {lo=jointLo;hi=jointHi;}
        // Else: the current page begins a fresh bamboo; never restore an older one.
      }
      this.bamboo={page:p,lo,hi,scale,width:this.container.clientWidth,
        maxScroll,rotation:page.viewport.rotation};
      if (!navigation) return {target:initialX,force:false}; // explicit recenter/first fit unchanged
      const current=this.container.scrollLeft;
      const target=Math.max(lo,Math.min(current,hi));
      // A 4px deadband must never conceal current-page safety violation.
      const force=current<range.lo-0.01 || current>range.hi+0.01;
      return {target,force};
    }
    async apply(record, p, token, explicit = false, initial = false, navigation = false, layoutChange = false) {
      const valid = () => !this.closed && this.host.enabled() &&
        this.mode !== "off" && token === this.epoch &&
        alive(this.app) && alive(this.container) &&
        this.document === this.app.pdfDocument &&
        (explicit || (!this.dragging && !this.manual &&
          (initial || this.host.now()-this.lastInput >= C.IDLE_MS)));
      if (!valid() || (!explicit && this.userHeldPage === p) ||
          (!explicit && !initial && !this.stable(token,p))) return;
      // PDF.js currentScale excludes its 96/72 CSS conversion; viewport.scale includes it.
      const unitScale = this.viewer.getPageView(p-1).viewport.scale / this.viewer.currentScale;
      const fitting = C.fitPageRecord(record, this.session.folioPattern, p);
      const content=this.mode==="height" ? this.spreadContent(p,record) : null;
      let decision;
      if (content) {
        const width=this.container.clientWidth;
        const horizontal=Math.max(0,(this.container.offsetHeight ?? this.container.clientHeight)-
          this.container.clientHeight);
        const scrollbar=Math.max(horizontal,
          (this.container.offsetWidth ?? width)-width,0);
        const fullHeight=this.container.clientHeight+horizontal;
        let fit=C.spreadScaleDecision(content,{width,height:fullHeight},
          this.viewer.currentScale,this.anchor,explicit && !navigation);
        // Predict the native horizontal scrollbar before writing PDF.js scale.
        if (this.paperLayoutWidth(fit.scale)>width)
          fit=C.spreadScaleDecision(content,{width,height:fullHeight-scrollbar},
            this.viewer.currentScale,this.anchor,explicit && !navigation);
        decision={...fit,safe:C.safeBox(fitting.raw,record.width,record.height,
          C.SAFETY,C.HEIGHT_SAFETY)};
      } else decision=C.scaleDecision(fitting,this.mode,
        {width:Math.max(1,this.container.clientWidth-16)/unitScale,
          height:Math.max(1,this.container.clientHeight-16)/unitScale},
        this.viewer.currentScale,this.anchor,explicit && !navigation);
      const currentPage = this.viewer.getPageView(p-1);
      const before = currentPage.div.getBoundingClientRect();
      const root = this.container.getBoundingClientRect();
      // A center in the page gap belongs to neither page: analyze/cache, but do not snap the view.
      const centerY = (root.top+root.bottom)/2;
      if (!explicit && (centerY < before.top || centerY > before.bottom)) return;
      // Preserve the restored/current PDF coordinate, including blank page margins.
      const anchorY = (centerY-before.top) / (this.viewer.currentScale*unitScale);
      let scaled = false;
      this.muted = true;
      try {
        if (decision.change && Math.abs(decision.scale-this.viewer.currentScale)>1e-6) {
          this.viewer.currentScaleValue = decision.scale;
          this.anchor = this.viewer.currentScale;
          scaled = true;
          this.metrics.writes?.push({ type: "scale", page: p, value: this.anchor, explicit, time: this.host.now() });
        }
        // Layout switches and page jumps read the new geometry immediately so
        // zoom and scrolling reach the same frame.
        // An explicit height fit is a single scale-and-center operation.
        // During initial reader restoration PDF.js can report the old scroll
        // in the next task, canceling the center and leaving the first lines
        // offscreen. The same synchronous layout read is used for spread turns.
        if (scaled && !navigation && !layoutChange && !(explicit && this.mode==="height"))
          await new Promise(resolve => this.host.setTimeout(resolve, 0));
        if (!valid()) return;
        const page = this.viewer.getPageView(p-1);
        const r = page.div.getBoundingClientRect();
        const scale = this.viewer.currentScale*unitScale;
        const box = decision.safe;
        const left = this.container.scrollLeft + r.left-root.left;
        const top = this.container.scrollTop + r.top-root.top;
        // Both axes use the same current content envelope, not the left sheet.
        const fittedContent=content && scaled ? this.spreadContent(p,record) : content;
        const x=fittedContent
          ? this.container.scrollLeft+(fittedContent.left+fittedContent.right)/2-root.left-this.container.clientWidth/2
          : left+(box[0]+box[2])*scale/2-this.container.clientWidth/2;
        const maxScroll=Math.max(0,this.container.scrollWidth-this.container.clientWidth);
        const originalX=Math.max(0,Math.min(x,maxScroll));
        const b=this.bambooTarget(p,fitting,page,root,scale,maxScroll,originalX,navigation);
        const targetX=b.target;
        // Adjacent page layouts often differ by only a few pixels. Do not
        // chase that precision: it produces visible jitter and forced layout.
        const deadband = explicit && !navigation ? 0.5 : 4; // auto page-turn keeps 4px jitter guard
        let horizontalWritten = false, verticalWritten = false;
        if (b.force || Math.abs(targetX-this.container.scrollLeft) >= deadband) {
          this.container.scrollLeft = targetX;
          horizontalWritten = true;
        }
        // Detailed margin diagnostics require a second layout read. Keep it
        // opt-in; normal navigation needs only the final target position.
        if (this.metrics.captureHorizontalFit) {
          const afterHorizontal = page.div.getBoundingClientRect();
          const actualLeft = afterHorizontal.left-root.left + box[0]*scale;
          const actualRight = root.left+this.container.clientWidth-afterHorizontal.left-box[2]*scale;
          this.metrics.lastHorizontalFit = {
            page:p,mode:this.mode,requestedScrollLeft:x,actualScrollLeft:this.container.scrollLeft,
            maxScrollLeft:Math.max(0,this.container.scrollWidth-this.container.clientWidth),
            viewportClientWidth:this.container.clientWidth,viewportRectWidth:root.width,
            scrollbarWidth:root.width-this.container.clientWidth,
            leftMargin:actualLeft,rightMargin:actualRight,delta:actualLeft-actualRight,
            widthBounds:[box[0],box[2]],fittingSource:Array.isArray(fitting.widthFitRaw)?"body":"full"
          };
        }
        // At unchanged scale leave scrollTop completely untouched (including subpixel rounding).
        // Only an explicit fit aligns content; automatic zoom compensates to retain the reading anchor.
        if ((explicit && !(navigation && this.mode === "width")) || scaled) {
          const y = (explicit && (this.mode === "height" || !navigation)) ? (this.mode === "height"
            ? (fittedContent
              ? this.container.scrollTop+(fittedContent.top+fittedContent.bottom)/2-root.top-this.container.clientHeight/2
              : top + (box[1]+box[3])*scale/2 - this.container.clientHeight/2)
            : top + box[1]*scale - 8)
            : top + anchorY*scale - (centerY-root.top);
          const targetY = Math.max(0,y);
          if (Math.abs(targetY-this.container.scrollTop) >= deadband) {
            this.container.scrollTop = targetY;
            verticalWritten = true;
          }
        }
        if (initial && scaled && !explicit) {
          this.openingAnchor = {page:p, zoom:this.viewer.currentScale, y:anchorY,
            top:this.container.scrollTop, height:root.bottom-root.top, at:this.host.now()};
          this.settleOpeningAnchor();
        }
        this.lastPage = p;
        if (this.mode==="height" && explicit) this.heightViewportFit={
          page:p, zoom:this.viewer.currentScale, spread:this.viewer.spreadMode||0,
          top:this.container.scrollTop,left:this.container.scrollLeft
        };
        if (horizontalWritten || verticalWritten) {
          this.metrics.writes?.push({type:"position",page:p,
            x:this.container.scrollLeft,y:this.container.scrollTop,
            horizontalWritten,verticalWritten,explicit,time:this.host.now()});
        } else {
          this.metrics.skippedPositionWrites = (this.metrics.skippedPositionWrites || 0)+1;
        }
        this.host.status(this.view, record.quality === "fallback" ? (record.reason || "unreliable") : null);
        // Mute only actual self-originated scroll events; no timer on a no-op.
        if (horizontalWritten || verticalWritten)
          await new Promise(resolve => this.host.setTimeout(resolve, 50));
      } finally { if (token === this.epoch) this.muted = false; }
    }
    toggle() {
      if (this.closed) return;
      this.epoch++; this.cancelTimer(); this.manual = false; this.muted = false; this.openingAnchor = null;
      this.pendingSpread = null;
      this.userHeldPage = null;
      this.host.clearTimeout(this.inputFlushTimer); this.inputFlushTimer = null;
      this.session.setEnabled(this.host.enabled());
      this.anchor = this.viewer.currentScale;
      if (this.host.enabled() && this.mode !== "off") this.ensureContinuous();
      this.view._updateViewStats();
      if (this.host.enabled() && this.mode !== "off") this.begin();
      else this.host.indexer?.stop(this);
    }
    close(unloading = false) {
      if (this.closed) return;
      this.host.indexer?.stop(this);
      this.closed = true; this.epoch++; this.cancelTimer();
      this.host.clearTimeout(this.inputFlushTimer); this.inputFlushTimer = null;
      this.pendingSpread = null;
      try { this.resize?.disconnect(); } catch (_) { /* frame already destroyed */ }
      for (const remove of this.listeners) try { remove(); } catch (_) { /* dead event target */ }
      for (const restore of this.restores.reverse()) try { restore(); } catch (_) { /* dead view */ }
      if (!unloading) try { if (!this.view._destroyed) this.view._updateViewStats(); } catch (_) { /* dead view */ }
    }
  }
  async function detect(app, win, p, rotation, token = null) {
    if (token?.cancelled) return null;
    const start = Date.now();
    const page = unwrap(await app.pdfDocument.getPage(p));
    if (token?.cancelled) return null;
    const viewerRotation = app.pdfViewer.pagesRotation || 0;
    const viewport = unwrap(page.getViewport(into(win,{ scale: 1, rotation: rotation ?? (page.rotate+viewerRotation)%360 })));
    let canvas;
    try {
      const content = unwrap(await page.getTextContent());
      if (token?.cancelled) return null;
      const folioAnalysis = C.textAndFolio(content,viewport);
      const text = folioAnalysis.all;
      const suspectText = C.textNeedsInkCalibration(text,viewport.width);
      // Print-intent rendering does not paint display-only annotations. Collect
      // their page-space rectangles so background bounds still protect them.
      let displayAnnotations=null, annotationUncertain=false;
      if (token) {
        try {
          displayAnnotations=unwrap(await page.getAnnotations(into(win,{intent:"display"})));
          if (!Array.isArray(displayAnnotations)) annotationUncertain=true;
        } catch (_) { annotationUncertain=true; }
        if (token.cancelled) return null;
      }
      // A strict PDF.js operator allowlist forbids graphics, scans and unknown paint ops.
      // Only then can the cheap text geometry replace offscreen rasterization.
      if (text && !suspectText) {
        try {
          const ops = unwrap(win.pdfjsLib)?.OPS || unwrap(app.pdfjsLib)?.OPS;
          const instructions = unwrap(await page.getOperatorList());
          if (token?.cancelled) return null;
          if (C.isTextOnlyOps(instructions,ops,text)) {
            // Annotation appearances may extend beyond text; a non-empty list is unsafe
            // for a text-only crop, even when the underlying page operations are text.
            const annotations=token ? displayAnnotations
              : unwrap(await page.getAnnotations(into(win,{intent:'display'})));
            if (token?.cancelled) return null;
            if (!annotationUncertain && Array.isArray(annotations) && annotations.length === 0)
              return {raw:text,width:viewport.width,height:viewport.height,rotation:viewport.rotation,
                viewerRotation,quality:'reliable',version:C.VERSION,fastPath:true,
                folio:folioAnalysis.folio,
                revision:app.pdfDocument.fingerprints?.join(':'),elapsedMs:Date.now()-start,rasterBytes:0};
          }
        } catch (_) { /* No reliable operator list: use the existing raster detector. */ }
      }
      // This is strictly the offscreen detector canvas, not the reader display.
      // A/B probes found 560px retains the observed ordinary content bounds
      // with much less pixel work than the previous 800px long edge.
      const factor = Math.min(1, 560 / Math.max(viewport.width,viewport.height));
      const low = unwrap(viewport.clone(into(win,{ scale: factor })));
      canvas = win.document.createElement("canvas");
      canvas.width = Math.ceil(low.width); canvas.height = Math.ceil(low.height);
      const context = unwrap(canvas.getContext("2d", { willReadFrequently: true }));
      // Zotero's PDF.js fork otherwise applies window.theme to offscreen renders too.
      context.skipBlender = true;
      context.fillStyle = "rgb(255,255,255)";
      context.fillRect(0,0,canvas.width,canvas.height);
      const renderTask=unwrap(page.render(into(win,{
        // Background PDF.js display renders may stall when an inactive iframe's
        // requestAnimationFrame is suspended. Print intent runs without RAF.
        canvasContext:context,viewport:low,background:"rgb(255,255,255)",
        intent:token ? "print" : "display"})));
      if (token) token.cancelRender=()=>renderTask.cancel();
      if (token?.cancelled) { renderTask.cancel(); return null; }
      await renderTask.promise;
      if (token?.cancelled) return null;
      const pixels = context.getImageData(0,0,canvas.width,canvas.height);
      // Copy once into the chrome realm instead of paying cross-compartment costs per pixel.
      const rgba = Components.utils.cloneInto(pixels.data,{});
      // The conservative fallback already keeps the full page when sparse
      // evidence is absent. A subsequent full pixel scan would only add CPU
      // to blank, dark, or dense pages without improving a safe fitting box.
      const ink = C.sparseInkBox({width:pixels.width,height:pixels.height,data:rgba});
      const estimated = ink.quality === "estimated";
      const support = estimated && suspectText
        ? C.sparseEdgeSupport(ink,pixels.width,pixels.height) : null;
      const body = estimated ? C.sparseBodyWidth(ink,pixels.width,pixels.height) : null;
      const raster = ink.box?.map(n => n/factor);
      const merged = C.reconcileTextInk(text,raster,viewport.width,
        suspectText && estimated,support,!!ink.rimSuppressed,viewport.height);
      const annotationBoxes=[];
      if (token && !annotationUncertain) for (const annotation of displayAnnotations) {
        try {
          const rect=unwrap(annotation.rect);
          if (!rect || rect.length!==4 || !Array.from(rect).every(Number.isFinite))
            throw Error("invalid annotation rectangle");
          const points=unwrap(viewport.convertToViewportRectangle(rect));
          if (!points || points.length!==4 || !Array.from(points).every(Number.isFinite))
            throw Error("unmappable annotation");
          annotationBoxes.push([
            C.clamp(Math.min(points[0],points[2]),0,viewport.width),
            C.clamp(Math.min(points[1],points[3]),0,viewport.height),
            C.clamp(Math.max(points[0],points[2]),0,viewport.width),
            C.clamp(Math.max(points[1],points[3]),0,viewport.height)
          ]);
        } catch (_) { annotationUncertain=true;break; }
      }
      const quality = annotationUncertain ? "fallback"
        : ink.quality === "estimated" ? "reliable" : ink.quality;
      const inkBox = quality === "reliable" && merged
        ? [C.clamp(merged[0],0,viewport.width),C.clamp(merged[1],0,viewport.height),
          C.clamp(merged[2],0,viewport.width),C.clamp(merged[3],0,viewport.height)]
        : [0,0,viewport.width,viewport.height];
      const raw = annotationBoxes.reduce((box,r)=>C.union(box,r),inkBox);
      let widthFitRaw;
      if (!annotationBoxes.length && !annotationUncertain &&
          body?.box && quality === "reliable") {
        const bodyPixels = body.box.map(n => n/factor);
        const central = folioAnalysis.centerText;
        const contentBox = C.union(bodyPixels,central);
        if (contentBox && contentBox[2]-contentBox[0] < raw[2]-raw[0]) {
          widthFitRaw=[C.clamp(contentBox[0],0,viewport.width),raw[1],
            C.clamp(contentBox[2],0,viewport.width),raw[3]];
        }
      }
      return { raw, widthFitRaw, width: viewport.width, height: viewport.height, rotation: viewport.rotation,
        quality, boundsKind: estimated ? "estimated" : "fallback",
        samplingRate: ink.visited ? ink.visited/(pixels.width*pixels.height) : 0,
        boundaryConfidence: support?.confidence || body?.confidence || 0,
        reason: suspectText && estimated &&
          (merged?.[0]>Math.min(text?.[0]??0,raster?.[0]??0)+.1 ||
            merged?.[2]<Math.max(text?.[2]??0,raster?.[2]??0)-.1)
          ? "text-ink-calibration" : ink.reason,
        version: C.VERSION, viewerRotation,
        revision: app.pdfDocument.fingerprints?.join(":"), elapsedMs: Date.now()-start,
        rasterBytes: canvas.width*canvas.height*4, copiedRasterBytes: rgba.byteLength };
    } catch (error) {
      if (token?.cancelled) return null; // intentional preemption is not a full-page result
      return { raw: [0,0,viewport.width,viewport.height], width: viewport.width, height: viewport.height,
        rotation: viewport.rotation, quality: "fallback", reason: "render-failed", detail: String(error), version: C.VERSION };
    } finally {
      if (token) token.cancelRender=null;
      if (canvas) { canvas.width = 0; canvas.height = 0; }
    }
  }
  class Plugin {
    constructor({ Zotero, Services, timers, cacheModule, diagnostics = false }) {
      this.Zotero = Zotero; this.Services = Services; this.timers = timers;
      this.cacheModule = cacheModule;
      this.diagnostics = diagnostics;
      this.cacheIO = null;
      try {
        // IOUtils/PathUtils are privileged window globals on Zotero 10, not
        // guaranteed to be exported by a resource://gre/modules ESM.
        const chromeWindow = Zotero.getMainWindows()[0];
        const IOUtils = chromeWindow?.IOUtils;
        const PathUtils = chromeWindow?.PathUtils;
        if (IOUtils && PathUtils) this.cacheIO = { IOUtils, PathUtils };
      } catch (_) { /* Keep the plugin functional if profile cache APIs are unavailable. */ }
      this.indexer = new C.IdleIndexer(this);
      this.controllers = new Map(); this.sessions = new Map(); this.toolbars = new Map();
      this.pending = new Set(); this.active = false;
      this.render = event => this.toolbar(event);
      this.observer = { observe: () => {
        for (const c of this.controllers.values()) c.toggle();
        this.updateButtons();
      } };
      this.modeObserver = { observe: () => {
        for (const c of this.controllers.values()) c.syncMode();
        this.updateButtons();
      } };
    }
    enabled() { return this.Services.prefs.getBoolPref(PREF, true); }
    bambooPad() { return 12; }
    mode() {
      const mode=this.Services.prefs.getStringPref(MODE, "width");
      return mode==="off" || mode==="height" ? mode : "width";
    }
    setMode(mode) { this.Services.prefs.setStringPref(MODE, mode); this.updateButtons(); }
    now() { return Date.now(); }
    setTimeout(fn,ms) { return this.timers.setTimeout(fn,ms); }
    clearTimeout(timer) { if (timer) this.timers.clearTimeout(timer); }
    error(error) { this.Zotero.logError(new Error(`MarginFit: ${error}`)); }
    async start() {
      this.active = true;
      this.Zotero.Reader.registerEventListener("renderToolbar",this.render,ID);
      this.Services.prefs.addObserver(PREF,this.observer);
      this.Services.prefs.addObserver(MODE,this.modeObserver);
      // A short discovery timer covers existing tabs, split panes, and detached reader windows.
      this.poll = this.timers.setInterval(() => this.discover(),500);
      this.discover();
    }
    activeReader() {
      const readers=this.Zotero.Reader._readers || [];
      const mainWindows=this.Zotero.getMainWindows();
      const hasFocus=w=>alive(w) && w.document?.hasFocus?.();
      const detached=readers.find(r=>!mainWindows.includes(r._window) && hasFocus(r._window));
      const selected=readers.find(r=>r.tabID && mainWindows.some(w=>
        alive(w) && w.Zotero_Tabs?.selectedID===r.tabID && hasFocus(w)));
      const focused=readers.find(r=>hasFocus(r._iframeWindow));
      return detached||selected||focused||null;
    }
    preferredIndexerController() {
      const readers=this.Zotero.Reader._readers || [];
      const controller=reader=>alive(reader?._internalReader) ? this.controllers.get(reader._internalReader._primaryView) : null;
      // Detect Margins is the indexing master switch. The Width/Height/OFF
      // fit toggle controls viewport adjustments, not background cache work.
      const eligible=c=>c && !c.closed && !c.session.paused &&
        c.session.cache.size < c.session.count;
      // Selected PDF tab wins even when an unfocused background PDF finishes a job.
      // Detached windows get priority when their own document is focused.
      const active=controller(this.activeReader());
      // Finish the currently selected PDF first. Only after it is fully cached
      // may the shared worker index another open PDF. Reuse the running target
      // for steady progress; otherwise scan waiting readers in open-tab order.
      if (eligible(active)) return active;
      if (eligible(this.indexer.target)) return this.indexer.target;
      for (const reader of readers) {
        const waiting=controller(reader);
        if (eligible(waiting)) return waiting;
      }
      return null;
    }
    discover() {
      if (!this.active) return;
      const live = new Set();
      for (const reader of this.Zotero.Reader._readers || []) {
        try {
        if (reader.type !== "pdf" && reader._type !== "pdf") continue;
        const internal = reader._internalReader;
        for (const view of [internal?._primaryView,internal?._secondaryView].filter(Boolean)) {
          if (!alive(view) || view._destroyed) continue;
          live.add(view);
          const existing = this.controllers.get(view);
          if (existing && existing.document !== existing.app.pdfDocument) {
            existing.close(); this.controllers.delete(view);
          }
          if (!this.controllers.has(view) && !this.pending.has(view)) this.attach(view);
        }
        if (reader._iframeWindow?.document) {
          const doc = reader._iframeWindow.document;
          const bar = this.toolbars.get(reader);
          if (bar?.isConnected && bar.ownerDocument === doc) {
            this.positionToolbar(doc, bar);
            this.removeDuplicateToolbars(doc,bar);
          } else this.toolbar({ reader, doc });
        }
        } catch (_) { /* A detached window can be destroyed between discovery ticks. */ }
      }
      for (const [view,c] of this.controllers) if (c.closed || !live.has(view) || !alive(view) || !alive(c.app)) {
        c.close(true); this.controllers.delete(view);
      }
      for (const [key,session] of this.sessions) if (![...this.controllers.values()].some(c => c.session === session)) {
        session.close(); this.sessions.delete(key);
      }
      for (const [reader,bar] of this.toolbars) if (!this.Zotero.Reader._readers.includes(reader)) {
        try { bar.remove(); } catch (_) { /* dead toolbar document */ }
        this.toolbars.delete(reader);
      }
      if (this.enabled()) {
        const target=this.preferredIndexerController();
        if (target!==this.indexer.target) {
          if (target) this.indexer.focus(target);
          else this.indexer.stop();
        }
      }
    }
    async attach(view) {
      this.pending.add(view);
      try {
        await view.initializedPromise;
        // Let the native restoration's queued scroll/layout events settle before observing input.
        await new Promise(resolve => this.setTimeout(resolve,100));
        if (!this.active || view._destroyed || this.controllers.has(view)) return;
        const app = view._iframeWindow?.PDFViewerApplication;
        if (!app?.pdfDocument || !app.pdfViewer?.container) return;
        // Share only a live PDFDocumentProxy. A reopened/revised file gets a fresh cache,
        // and closing one window cannot invalidate another proxy's detector.
        const key = app.pdfDocument;
        let session = this.sessions.get(key);
        if (!session) {
          let store = null;
          if (this.cacheIO && this.cacheModule) {
            const {IOUtils,PathUtils}=this.cacheIO;
            if (!this.active || view._destroyed || app.pdfDocument !== key) return;
            store = new this.cacheModule.Store({io:IOUtils,path:PathUtils,timers:this.timers,
              fingerprints:app.pdfDocument.fingerprints,count:app.pdfDocument.numPages});
          }
          // Rebuild viewport metadata without rasterization. Legacy rows may have
          // trimmed ink on either side, so Height Fit uses the full paper width.
          const restore = (p,record) => {
            try {
              const viewport=app.pdfViewer.getPageView(p-1).viewport;
              const scale=viewport.scale;
              if (!Number.isFinite(scale) || scale <= 0) return null;
              const width=viewport.width/scale,height=viewport.height/scale;
              const box=record.raw;
              if (!this.cacheModule.validBox(box,width,height)) return null;
              const raw=record.legacy ? [0,box[1],width,box[3]] : box;
              const widthFitRaw=record.legacy ? box : record.widthFitRaw;
              return {raw,widthFitRaw,width,height,rotation:viewport.rotation,
                viewerRotation:app.pdfViewer.pagesRotation||0,
                quality:"reliable",version:C.VERSION};
            } catch (_) { return null; }
          };
          session = new C.Session(app.pdfDocument.numPages,
            (p,r,token) => detect(app,view._iframeWindow,p,r,token),
            {store,restore,diagnostics:this.diagnostics});
          this.sessions.set(key,session);
        }
        this.controllers.set(view,new Controller(view,session,this));
      } catch (error) { if (!/dead object/i.test(String(error))) this.error(error); }
      finally { this.pending.delete(view); }
    }
    strings() {
      return { width:"Fit Width / \u9002\u5408\u5bbd\u5ea6",
        height:"Fit Height / \u9002\u5408\u9ad8\u5ea6",
        detect:"Detect Margins / \u8bc6\u522b\u8fb9\u754c",
        spread:["Single Page / \u5355\u9875","Odd Spreads (1-2, 3-4) / \u5947\u6570\u9875\u8de8\u9875",
          "Even Spreads (cover, 2-3) / \u5076\u6570\u9875\u8de8\u9875"] };
    }
    detectTitle(fallback = false, reason = "") {
      const state = this.enabled() ? ["On", "开启"] : ["Off", "关闭"];
      const labels = {
        background:["dark/nonwhite page edges","页面边缘非白色"],
        blank:["blank/unrecognized page","空白或无法识别"],
        "dense-background":["dense graphic or background","墨迹过密或背景复杂"],
        "render-failed":["page rendering failed","页面渲染失败"],
        unreliable:["insufficient geometry confidence","边界置信度不足"]
      };
      const detail = labels[reason] || (reason ? [reason,"边界不确定"] : null);
      return `Detect Margins: ${state[0]}${fallback ? " — Uncertain page boundaries; keeping the current view" : ""}` +
        ` / 识别边界：${state[1]}${fallback ? " — 无法可靠识别，保留当前视图" : ""}` +
        (fallback && detail ? ` (${detail[0]} / ${detail[1]})` : "");
    }
    removeDuplicateToolbars(doc,keep) {
      // A Zotero reader may re-render its toolbar while an older controller is
      // still being disposed. The Map alone cannot identify orphaned DOM bars.
      // Keep exactly one plugin toolbar in each document, not one per callback.
      for (const bar of doc.querySelectorAll(".marginfit-toolbar"))
        if (bar !== keep) bar.remove();
    }
    positionToolbar(doc,bar,append) {
      // Zotero's renderToolbar append callback targets the right-hand section.
      // Hide Reset Zoom through the plugin-owned stylesheet so our Width button
      // takes its original position in the left section,
      // including when Zotero re-renders the toolbar after initial construction.
      const zoom = doc.getElementById("zoomAuto");
      const nativeZoom = doc.getElementById("zoomIn") || zoom;
      const nativeColor = nativeZoom && doc.defaultView?.getComputedStyle(nativeZoom).color;
      if (nativeColor && bar.style.color !== nativeColor) bar.style.color = nativeColor;
      if (zoom?.parentNode) {
        if (bar.parentNode !== zoom.parentNode || bar.previousElementSibling !== zoom)
          zoom.after(bar);
      } else if (!bar.isConnected && append) append(bar);
      return bar.isConnected;
    }
    toolbar({ reader,doc,append }) {
      if (!this.active || (reader.type !== "pdf" && reader._type !== "pdf")) return;
      const old = this.toolbars.get(reader);
      try {
        if (old?.isConnected && old.ownerDocument === doc) {
          this.positionToolbar(doc,old,append);
          this.removeDuplicateToolbars(doc,old);
          this.updateButtons(); return;
        }
        old?.remove();
      } catch (_) { /* previous iframe is dead */ }
      const bar = doc.createElement("span");
      bar.className = "marginfit-toolbar";
      const style = doc.createElement("style");
      style.textContent = `#zoomAuto {display:none !important}
        .marginfit-toolbar {display:inline-flex;align-items:center;gap:2px;margin-inline:4px;-moz-window-dragging:no-drag}
        .marginfit-toolbar button {font:inherit;color:inherit;border:0;background:transparent;cursor:pointer;min-width:28px;height:28px;border-radius:4px;padding:4px;-moz-window-dragging:no-drag}
        .marginfit-toolbar button:hover {background:color-mix(in srgb,currentColor 13%,transparent)}
        .marginfit-toolbar button[aria-pressed=true] {background:color-mix(in srgb,currentColor 25%,transparent);box-shadow:inset 0 0 0 1px currentColor}
        .marginfit-toolbar button:focus-visible {outline:2px solid Highlight;outline-offset:1px}
        .marginfit-toolbar svg {display:block;width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;pointer-events:none}`;
      const button = (name,path) => {
        const el = doc.createElement("button"); el.type = "button"; el.dataset.marginfit = name;
        el.className = "toolbar-button";
        const svg = doc.createElementNS("http://www.w3.org/2000/svg","svg");
        svg.setAttribute("viewBox","0 0 24 24"); svg.setAttribute("aria-hidden","true");
        const line = doc.createElementNS(svg.namespaceURI,"path"); line.setAttribute("d",path);
        svg.append(line); el.append(svg); return el;
      };
      const width = button("width","M3 5v14M21 5v14M5 12h14M9 8l-4 4 4 4M15 8l4 4-4 4");
      const height = button("height","M5 3h14M5 21h14M12 5v14M8 9l4-4 4 4M8 15l4 4 4-4");
      const toggle = button("detect","M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5M7 7h10v10H7z");
      // Classic paper icon: one outline, or two pages with odd/even filled alternately.
      const spread=doc.createElement("button");
      spread.type="button"; spread.dataset.marginfit="spread"; spread.className="toolbar-button";
      const paper=doc.createElementNS("http://www.w3.org/2000/svg","svg");
      paper.setAttribute("viewBox","0 0 24 24");
      paper.setAttribute("aria-hidden","true");
      for (const [name,outline,fold] of [
        ["single","M7 2.5H14L17 5.5V21H7Z","M14 2.5V5.5H17"],
        ["left","M2 4H8L11 7V20H2Z","M8 4V7H11"],
        ["right","M13 4H19L22 7V20H13Z","M19 4V7H22"]
      ]) {
        const sheet=doc.createElementNS(paper.namespaceURI,"path");
        sheet.setAttribute("d",outline);
        sheet.setAttribute("data-sheet",name);
        const corner=doc.createElementNS(paper.namespaceURI,"path");
        corner.setAttribute("d",fold);
        corner.setAttribute("data-fold",name);
        paper.append(sheet,corner);
      }
      spread.append(paper);
      width.addEventListener("click", () => this.clickMode(reader,"width"));
      height.addEventListener("click", () => this.clickMode(reader,"height"));
      toggle.addEventListener("click", () => this.Services.prefs.setBoolPref(PREF,!this.enabled()));
      spread.addEventListener("click", () => this.cycleSpread(reader));
      bar.append(style,width,height,toggle,spread);
      if (!this.positionToolbar(doc,bar,append)) return;
      this.removeDuplicateToolbars(doc,bar);
      this.toolbars.set(reader,bar);
      this.updateButtons(); this.discoverViews(reader);
    }
    cycleSpread(reader) {
      const view=reader._internalReader?._primaryView;
      const controller=this.controllers.get(view);
      const viewer=controller?.viewer || view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
      if(!viewer)return;
      // PDF.js SpreadMode: NONE=0, ODD=1, EVEN=2.
      const spread=((controller?.pendingSpread?.spread ?? viewer.spreadMode)+1)%3;
      if (controller && typeof view.setSpreadMode === "function") return view.setSpreadMode(spread);
      viewer.spreadMode=spread;
      this.updateButtons();
    }
    clickMode(reader,mode) {
      const view=reader._internalReader?._primaryView;
      const c=this.controllers.get(view);
      if (c) return c.toggleMode(mode);
      // The toolbar can be mounted just before the reader controller attaches.
      this.setMode(this.mode()===mode?"off":mode);
    }
    discoverViews(reader) {
      for (const view of [reader._internalReader?._primaryView,reader._internalReader?._secondaryView].filter(Boolean))
        if (!this.pending.has(view) && !this.controllers.has(view)) this.attach(view);
    }
    updateButtons() {
      const t = this.strings();
      for (const [reader,bar] of this.toolbars) {
        try {
        const width = bar.querySelector('[data-marginfit="width"]');
        const height = bar.querySelector('[data-marginfit="height"]');
        const toggle = bar.querySelector('[data-marginfit="detect"]');
        const spread=bar.querySelector('[data-marginfit="spread"]');
        const view=reader._internalReader?._primaryView;
        const mode=this.controllers.get(view)?.viewer?.spreadMode ??
          view?._iframeWindow?.PDFViewerApplication?.pdfViewer?.spreadMode ?? 0;
        if(spread) {
          spread.dataset.spreadMode=String(mode);
          for (const part of ["single","left","right"]) {
            const shown=mode===0 ? part==="single" : part!=="single";
            const solid=(mode===1 && part==="left") || (mode===2 && part==="right");
            const sheet=spread.querySelector('[data-sheet="'+part+'"]');
            const fold=spread.querySelector('[data-fold="'+part+'"]');
            sheet?.setAttribute("display",shown?"inline":"none");
            sheet?.setAttribute("fill",solid?"currentColor":"none");
            fold?.setAttribute("display",shown&&!solid?"inline":"none");
          }
          spread.title=t.spread[mode] || t.spread[0];
          spread.setAttribute("aria-label",spread.title);
          spread.setAttribute("aria-pressed",String(mode!==0));
        }
        width.title=t.width;
        width.setAttribute("aria-label",t.width);
        width.setAttribute("aria-pressed",String(this.mode()==="width"));
        height.title = t.height;
        height.setAttribute("aria-label",t.height);
        height.setAttribute("aria-pressed",String(this.mode()==="height"));
        // Preserve a per-document fallback explanation across toolbar updates.
        // The ON/OFF preference change must not silently erase the diagnosis.
        toggle.title = this.detectTitle(this.enabled() && toggle.dataset.status==="fallback",toggle.dataset.reason || "");
        toggle.setAttribute("aria-label",t.detect);
        toggle.setAttribute("aria-pressed",String(this.enabled()));
        } catch (_) { /* closed iframe; discovery will remove this entry */ }
      }
    }
    status(view,reason) {
      for (const [reader,bar] of this.toolbars) {
        try {
        if (![reader._internalReader?._primaryView,reader._internalReader?._secondaryView].includes(view)) continue;
        const toggle = bar.querySelector('[data-marginfit="detect"]');
        toggle.title = this.detectTitle(!!reason,reason);
        toggle.dataset.status = reason ? "fallback" : "ready";
        toggle.dataset.reason = reason || "";
        } catch (_) { /* closed iframe */ }
      }
    }
    stop() {
      this.active = false;
      this.indexer.close();
      this.timers.clearInterval(this.poll);
      this.Services.prefs.removeObserver(PREF,this.observer);
      this.Services.prefs.removeObserver(MODE,this.modeObserver);
      this.Zotero.Reader.unregisterEventListener("renderToolbar",this.render);
      for (const c of this.controllers.values()) c.close();
      for (const s of this.sessions.values()) s.close();
      for (const b of this.toolbars.values()) try { b.remove(); } catch (_) { /* closed reader */ }
      this.controllers.clear(); this.sessions.clear(); this.toolbars.clear();
    }
  }
  return { Plugin, Controller, detect, PREF, MODE, ID };
})();
if (typeof module !== "undefined") module.exports = MarginFitRuntime;
