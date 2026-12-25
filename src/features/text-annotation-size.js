/* Fit PDF Add Text annotation bounds after editing, using rendered content. */

var ZoteroPluginTextAnnotationSize = (() => {
  const EVENTS = ["renderToolbar", "renderTextSelectionPopup"];
  const PDF_SELECTOR = ".customAnnotationLayer textarea.textAnnotation";
  const SIDEBAR_SELECTOR = "#annotationsView [data-sidebar-annotation-id] .comment .editor > .content";
  const READERS = new Map();
  let session;

  // All annotation arrays and objects sent to the native manager stay in the
  // reader realm. The bootstrap exchanges only JSON strings and DOM documents.
  function createBridge(internal) {
    const patches = new Map();
    let enabled = true;

    function views() {
      const list = [];
      for (const wrapper of [internal._primaryView, internal._secondaryView]) {
        const view = wrapper?._view || wrapper;
        if (view) list.push(view);
      }
      return list;
    }

    function restoreView(view, patch) {
      if (view.adjustTextAnnotationPosition !== patch.wrapper) return;
      if (patch.descriptor) Object.defineProperty(view, "adjustTextAnnotationPosition", patch.descriptor);
      else delete view.adjustTextAnnotationPosition;
    }

    function patchViews() {
      if (!enabled) return;
      const current = new Set(views());
      for (const [oldView, patch] of patches) {
        if (!current.has(oldView)) {
          restoreView(oldView, patch);
          patches.delete(oldView);
        }
      }
      for (const view of current) {
        if (patches.has(view) || typeof view.adjustTextAnnotationPosition !== "function") continue;
        const original = view.adjustTextAnnotationPosition;
        const descriptor = Object.getOwnPropertyDescriptor(view, "adjustTextAnnotationPosition");
        const wrapper = function (annotation, options, ...rest) {
          const result = original.call(this, annotation, options, ...rest);
          if (!enabled || !annotation || annotation.type !== "text") return result;
          const oldRect = annotation.position?.rects?.[0];
          const newRect = result?.rects?.[0];
          if (!oldRect || !newRect) return result;
          const oldWidth = oldRect[2] - oldRect[0];
          const newWidth = newRect[2] - newRect[0];
          // Prevent native newline transitions from shrinking box width and
          // squeezing the trailing 1-2 characters onto a visual wrapped line.
          if (typeof annotation.comment === "string" && annotation.comment.includes("\n")
              && oldWidth > 0 && newWidth > 0 && newWidth < oldWidth - 0.25) {
            const fallback = original.call(this, annotation, {
              ...(options || {}),
              adjustSingleLineWidth: false,
            }, ...rest);
            const fbRect = fallback?.rects?.[0];
            if (fbRect && fbRect[2] - fbRect[0] >= oldWidth - 0.25 && fbRect[3] > fbRect[1]) {
              return fallback;
            }
            const next = JSON.parse(JSON.stringify(result));
            const height = newRect[3] - newRect[1];
            const angle = (next.rotation || 0) * Math.PI / 180;
            const cos = Math.cos(angle), sin = Math.sin(angle);
            const cx = (newRect[0] + newRect[2] + cos * (oldWidth - newWidth)) / 2;
            const cy = (newRect[1] + newRect[3] + sin * (oldWidth - newWidth)) / 2;
            next.rects = [[cx - oldWidth / 2, cy - height / 2, cx + oldWidth / 2, cy + height / 2]
              .map(value => Math.round(value * 1000) / 1000)];
            return next;
          }
          return result;
        };
        Object.defineProperty(view, "adjustTextAnnotationPosition", {
          configurable: true, enumerable: descriptor?.enumerable ?? false,
          writable: true, value: wrapper,
        });
        patches.set(view, { descriptor, wrapper });
      }
    }

    function find(id, doc) {
      const manager = internal._annotationManager;
      const annotation = manager?._getAnnotationByID?.(id);
      if (!annotation || annotation.type !== "text" || annotation.readOnly
          || manager._readOnly || internal._state?.readOnly) return null;
      for (const view of views()) {
        if (view?._iframeWindow?.document !== doc || view._readOnly || view.action) continue;
        const page = view.getPageByIndex?.(annotation.position.pageIndex)?.originalPage;
        if (page?.viewport?.scale > 0) return { manager, annotation, view, page };
      }
      return null;
    }

    patchViews();
    return {
      sync() { patchViews(); },
      restore() {
        enabled = false;
        for (const [view, patch] of patches) restoreView(view, patch);
        patches.clear();
      },
      resizing(doc) {
        for (const view of views()) {
          const action = view?.action;
          if (view?._iframeWindow?.document === doc && action?.type === "resize"
              && action.triggered && action.annotation?.type === "text") return action.annotation.id;
        }
        return null;
      },
      get(id, doc) {
        const found = find(id, doc);
        return found ? JSON.stringify({ annotation: found.annotation,
          scale: found.page.viewport.scale, page: found.page.viewport.viewBox }) : null;
      },
      resize(serialized, doc) {
        const request = JSON.parse(serialized);
        const found = find(request.id, doc);
        if (!found) return false;
        const { annotation, manager } = found;
        if (annotation.comment !== request.comment
            || JSON.stringify(annotation.position) !== request.position) return false;
        let position;
        if (request.source) {
          // Restore room for raw TeX before the native textarea receives focus.
          position = found.view.adjustTextAnnotationPosition(annotation, {
            adjustSingleLineWidth: true, enableSingleLineMaxWidth: true,
          });
          const rect = position?.rects?.[0];
          if (!rect || !(rect[2] > rect[0] && rect[3] > rect[1])) return false;
        } else {
          const { width, height } = request;
          if (![width, height].every(value => Number.isFinite(value) && value > 0)) return false;
          position = JSON.parse(JSON.stringify(annotation.position));
          const rect = position.rects[0];
          const oldWidth = rect[2] - rect[0], oldHeight = rect[3] - rect[1];
          const angle = (position.rotation || 0) * Math.PI / 180;
          const cos = Math.cos(angle), sin = Math.sin(angle);
          // Keep the rendered top-left fixed, including rotated annotations.
          const cx = (rect[0] + rect[2] + cos * (width - oldWidth) + sin * (height - oldHeight)) / 2;
          const cy = (rect[1] + rect[3] + sin * (width - oldWidth) - cos * (height - oldHeight)) / 2;
          const next = [cx - width / 2, cy - height / 2, cx + width / 2, cy + height / 2];
          const page = found.page.viewport.viewBox;
          if (page?.length === 4) {
            const extentX = (Math.abs(cos) * width + Math.abs(sin) * height) / 2;
            const extentY = (Math.abs(sin) * width + Math.abs(cos) * height) / 2;
            const dx = Math.max(page[0] - (cx - extentX), Math.min(0, page[2] - (cx + extentX)));
            const dy = Math.max(page[1] - (cy - extentY), Math.min(0, page[3] - (cy + extentY)));
            for (let i = 0; i < 4; i++) next[i] += i % 2 ? dy : dx;
          }
          if (next.every((value, i) => Math.abs(value - rect[i]) < 0.25)) return false;
          position.rects = [next.map(value => Math.round(value * 1000) / 1000)];
        }
        // Native PDF position updates require sortIndex. Keep the existing
        // ordering when fitting content at its anchor, without resaving source
        // or triggering the manager's source-based measurement path.
        manager.updateAnnotations([{ id: annotation.id, position, sortIndex: annotation.sortIndex }]);
        return true;
      },
    };
  }

  function active(state) { return session === state.session && !state.closed; }
  function report(error) {
    Zotero.debug("[zotero-plugin] text annotation size: " + error);
    Zotero.logError?.(error);
  }

  function pdfNode(state, id) {
    for (const [doc, entry] of state.documents) {
      if (entry.sidebar) continue;
      for (const node of doc.querySelectorAll(PDF_SELECTOR)) {
        if (node.getAttribute("data-id") === id) return node;
      }
    }
    return null;
  }

  const STYLE_PROPERTIES = [
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch",
    "fontVariant", "fontKerning", "lineHeight", "direction",
    "letterSpacing", "wordSpacing", "tabSize", "textRendering",
  ];

  function px(value) {
    return parseFloat(value) || 0;
  }

  function measure(node, scale, annotation, preserveWidth = false) {
    const doc = node.ownerDocument;
    const style = doc.defaultView.getComputedStyle(node);
    const rect = annotation.position.rects[0];
    const rectWidth = rect[2] - rect[0];
    const width = rectWidth * scale;
    if (!(width > 0) || !node.value.trim()) return null;
    const preview = Array.from(node.parentElement.parentElement.children).find(child =>
      child.classList.contains("zotero-plugin-math-preview")
      && child.getAttribute("data-zotero-plugin-source-id") === annotation.id);
    // Account for box-sizing padding (and border on native textareas) so
    // fitting outer bounds never squeezes the inner text area into wrapping.
    const padX = px(style.paddingLeft) + px(style.paddingRight);
    const padY = px(style.paddingTop) + px(style.paddingBottom);
    const borderX = preview ? 0 : px(style.borderLeftWidth) + px(style.borderRightWidth);
    const borderY = preview ? 0 : px(style.borderTopWidth) + px(style.borderBottomWidth);
    const insetX = preview || style.boxSizing !== "content-box" ? padX + borderX : 0;
    const insetY = preview || style.boxSizing !== "content-box" ? padY + borderY : 0;
    const innerWidth = Math.max(1, width - insetX);
    const probe = preview?.firstElementChild?.cloneNode(true) || doc.createElement("div");
    if (!preview) probe.textContent = node.value;
    probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;left:0;top:0;
      display:inline-block;box-sizing:content-box;width:${preserveWidth ? innerWidth + "px" : "max-content"};max-width:${innerWidth}px;
      height:auto;min-width:0;min-height:0;margin:0;padding:0;border:0;transform:none;
      white-space:pre-wrap;overflow-wrap:${preview ? "anywhere" : style.overflowWrap || "break-word"};
      word-break:${preview ? "normal" : style.wordBreak || "normal"};`;
    for (const property of STYLE_PROPERTIES) {
      if (style[property]) probe.style[property] = style[property];
    }
    doc.body.appendChild(probe);
    try {
      const bounds = probe.getBoundingClientRect();
      if (!(bounds.width > 0 && bounds.height > 0)) return null;
      const contentWidth = preserveWidth ? innerWidth
        : Math.min(innerWidth, Math.max(bounds.width, probe.scrollWidth));
      const renderedScale = preview ? Math.min(1, contentWidth / Math.max(contentWidth, probe.scrollWidth)) : 1;
      // Keep both a PDF-point floor and a CSS-pixel floor across zoom levels
      // without growing wrapped multi-line boxes past their current width.
      const extraX = Math.max(2.5, 2 / scale);
      const extraY = Math.max(1, 1 / scale);
      return {
        width: preserveWidth ? rectWidth
          : Math.max(annotation.position.fontSize, Math.min(rectWidth, (contentWidth + insetX) / scale + extraX)),
        height: Math.max(annotation.position.fontSize, (bounds.height * renderedScale + insetY) / scale + extraY),
      };
    } finally {
      probe.remove();
    }
  }

  function measureRawHeight(node, scale, annotation, targetWidth) {
    const doc = node.ownerDocument;
    const style = doc.defaultView.getComputedStyle(node);
    const padX = px(style.paddingLeft) + px(style.paddingRight);
    const padY = px(style.paddingTop) + px(style.paddingBottom);
    const borderX = px(style.borderLeftWidth) + px(style.borderRightWidth);
    const borderY = px(style.borderTopWidth) + px(style.borderBottomWidth);
    const insetX = style.boxSizing !== "content-box" ? padX + borderX : 0;
    const insetY = style.boxSizing !== "content-box" ? padY + borderY : 0;
    const innerWidth = Math.max(1, targetWidth * scale - insetX);
    const probe = doc.createElement("div");
    const value = node.value || "";
    probe.textContent = value.endsWith("\n") ? value + "\u200b" : value;
    probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;left:0;top:0;
      display:inline-block;box-sizing:content-box;width:${innerWidth}px;max-width:${innerWidth}px;
      height:auto;min-width:0;min-height:0;margin:0;padding:0;border:0;transform:none;
      white-space:pre-wrap;overflow-wrap:${style.overflowWrap || "break-word"};
      word-break:${style.wordBreak || "normal"};`;
    for (const property of STYLE_PROPERTIES) {
      if (style[property]) probe.style[property] = style[property];
    }
    doc.body.appendChild(probe);
    try {
      const bounds = probe.getBoundingClientRect();
      if (!(bounds.height > 0)) return null;
      return Math.max(annotation.position.fontSize,
        (bounds.height + insetY) / scale + Math.max(2, 2 / scale));
    } finally {
      probe.remove();
    }
  }

  function restoreEditWidth(state, id) {
    if (!active(state)) return false;
    const minWidth = state.editMinWidth.get(id);
    if (!(minWidth > 0)) return false;
    const node = pdfNode(state, id);
    if (!node || node.ownerDocument.activeElement !== node) return false;
    const serialized = state.bridge.get(id, node.ownerDocument);
    if (!serialized) return false;
    const { annotation, scale } = JSON.parse(serialized);
    const rect = annotation.position.rects[0];
    const rectWidth = rect[2] - rect[0], rectHeight = rect[3] - rect[1];
    if (rectWidth >= minWidth - 0.25) {
      if (rectWidth > minWidth) state.editMinWidth.set(id, rectWidth);
      return false;
    }
    const height = measureRawHeight(node, scale, annotation, minWidth) || rectHeight;
    return state.bridge.resize(JSON.stringify({ id, comment: annotation.comment,
      position: JSON.stringify(annotation.position), source: false,
      width: minWidth, height }), node.ownerDocument);
  }

  function recordEditWidth(state, id, doc, node) {
    const serialized = state.bridge.get(id, doc);
    if (!serialized) return;
    const { annotation, scale } = JSON.parse(serialized);
    const rect = annotation.position.rects[0];
    const domWidth = node?.offsetWidth > 0 && scale > 0 ? node.offsetWidth / scale : 0;
    const width = Math.max(rect[2] - rect[0], domWidth);
    if (width > 0) state.editMinWidth.set(id, Math.max(state.editMinWidth.get(id) || 0, width));
  }

  function clearTimer(state, id) {
    if (state.timers.has(id)) state.window.clearTimeout(state.timers.get(id));
    state.timers.delete(id);
  }

  function resize(state, id, source, preserveWidth = false) {
    if (!active(state)) return false;
    const node = pdfNode(state, id);
    if (!node || (!source && node.ownerDocument.activeElement === node)) return false;
    const serialized = state.bridge.get(id, node.ownerDocument);
    if (!serialized) return false;
    const { annotation, scale } = JSON.parse(serialized);
    const size = source ? {} : measure(node, scale, annotation, preserveWidth);
    if (!size) return false;
    return state.bridge.resize(JSON.stringify({ id, comment: annotation.comment,
      position: JSON.stringify(annotation.position), source, ...size }), node.ownerDocument);
  }

  function ensureSourceHeight(state, id) {
    if (!active(state)) return false;
    const node = pdfNode(state, id);
    if (!node || node.ownerDocument.activeElement !== node) return false;
    if (!(node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 1)) return false;
    const serialized = state.bridge.get(id, node.ownerDocument);
    if (!serialized) return false;
    const { annotation, scale } = JSON.parse(serialized);
    const rect = annotation.position.rects[0];
    const rectWidth = rect[2] - rect[0], rectHeight = rect[3] - rect[1];
    const style = node.ownerDocument.defaultView.getComputedStyle(node);
    const borderY = style.boxSizing !== "content-box"
      ? px(style.borderTopWidth) + px(style.borderBottomWidth) : 0;
    const height = Math.max(annotation.position.fontSize,
      (node.scrollHeight + borderY) / scale + Math.max(2, 2 / scale));
    if (!(height > rectHeight + 0.5)) return false;
    return state.bridge.resize(JSON.stringify({ id, comment: annotation.comment,
      position: JSON.stringify(annotation.position), source: false,
      width: rectWidth, height }), node.ownerDocument);
  }

  function scheduleSourceFit(state, id) {
    clearTimer(state, id);
    // Click-to-focus may fire while a pointer action is still active, or native
    // source sizing may leave raw TeX taller than the textarea. Re-check after
    // pointer/React settlement so overflowing lines remain visible while editing.
    state.timers.set(id, state.window.setTimeout(async () => {
      state.timers.delete(id);
      try {
        const node = pdfNode(state, id);
        if (!node || node.ownerDocument.activeElement !== node) return;
        await node.ownerDocument.fonts.ready;
        if (!active(state) || node.ownerDocument.activeElement !== node) return;
        if (state.pendingSource.has(id) && resize(state, id, true)) {
          state.pendingSource.delete(id);
          await new Promise(resolve => node.ownerDocument.defaultView.requestAnimationFrame(resolve));
          if (!active(state) || node.ownerDocument.activeElement !== node) return;
        }
        ensureSourceHeight(state, id);
      } catch (error) { report(error); }
    }, 50));
  }

  function scheduleFit(state, id, preserveWidth = false) {
    clearTimer(state, id);
    // Native input/React updates run before measuring the final MathJax preview.
    state.timers.set(id, state.window.setTimeout(async () => {
      state.timers.delete(id);
      try {
        const node = pdfNode(state, id);
        if (!node) return;
        await node.ownerDocument.fonts.ready;
        resize(state, id, false, preserveWidth);
      } catch (error) { report(error); }
    }, 50));
  }

  function removeDocument(state, doc) {
    const entry = state.documents.get(doc);
    if (!entry) return;
    state.documents.delete(doc);
    for (const type of ["focusin", "focusout"]) doc.removeEventListener(type, entry.onEdit, true);
    if (entry.onInputGuard) {
      for (const type of ["keydown", "beforeinput", "input"]) doc.removeEventListener(type, entry.onInputGuard, true);
    }
    if (entry.onPointerUp) doc.removeEventListener("pointerup", entry.onPointerUp, true);
  }

  function scan(state) {
    if (!active(state)) return;
    try { state.bridge.sync(); } catch (error) { report(error); }
    const documents = new Set([state.document]);
    for (const iframe of state.document.querySelectorAll("iframe")) {
      if (!iframe.getAttribute("src")?.includes("pdf/web/viewer.html")) continue;
      const doc = iframe.contentDocument;
      if (doc?.head && doc.documentURI !== "about:blank") documents.add(doc);
    }
    for (const doc of state.documents.keys()) {
      if (!documents.has(doc)) removeDocument(state, doc);
    }
    for (const doc of documents) {
      if (state.documents.has(doc)) continue;
      const sidebar = doc === state.document;
      const selector = sidebar ? SIDEBAR_SELECTOR : PDF_SELECTOR;
      const entry = { sidebar };
      state.documents.set(doc, entry);
      entry.onEdit = event => {
        const node = event.target.closest?.(selector);
        if (!node) return;
        const id = sidebar ? node.closest("[data-sidebar-annotation-id]")?.getAttribute("data-sidebar-annotation-id")
          : node.getAttribute("data-id");
        if (!id) return;
        if (event.type === "focusin") {
          clearTimer(state, id);
          state.editMinWidth.delete(id);
          let expanded = false;
          try { expanded = !!resize(state, id, true); } catch (error) { report(error); }
          if (expanded) state.pendingSource.delete(id);
          else state.pendingSource.add(id);
          if (!sidebar) scheduleSourceFit(state, id);
        } else {
          state.pendingSource.delete(id);
          state.editMinWidth.delete(id);
          scheduleFit(state, id);
        }
      };
      for (const type of ["focusin", "focusout"]) doc.addEventListener(type, entry.onEdit, true);
      if (!sidebar) {
        entry.onInputGuard = event => {
          const node = event.target.closest?.(PDF_SELECTOR);
          if (!node) return;
          const id = node.getAttribute("data-id");
          if (!id) return;
          try {
            if (event.type === "keydown") {
              if (event.key === "Enter") recordEditWidth(state, id, doc, node);
            } else if (event.type === "beforeinput") {
              if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph"
                  || event.data?.includes("\n")) {
                recordEditWidth(state, id, doc, node);
              }
            } else if (event.type === "input" && state.editMinWidth.has(id)) {
              // Run right after native/React input handling so any width shrink
              // triggered by inserting a newline is undone before paint.
              void Promise.resolve().then(() => {
                try {
                  if (!restoreEditWidth(state, id) && active(state) && state.editMinWidth.has(id)) {
                    doc.defaultView.requestAnimationFrame(() => {
                      try { restoreEditWidth(state, id); } catch (error) { report(error); }
                    });
                  }
                } catch (error) { report(error); }
              });
            }
          } catch (error) { report(error); }
        };
        for (const type of ["keydown", "beforeinput", "input"]) doc.addEventListener(type, entry.onInputGuard, true);
        entry.onPointerUp = () => {
          try {
            // Observe before the native window pointerup handler commits the
            // source-measured resize, then fit its final rendered height.
            const id = state.bridge.resizing(doc);
            if (id) {
              state.editMinWidth.delete(id);
              scheduleFit(state, id, true);
            } else if (doc.activeElement?.matches?.(PDF_SELECTOR)) {
              const activeId = doc.activeElement.getAttribute("data-id");
              if (activeId && state.pendingSource.has(activeId)) scheduleSourceFit(state, activeId);
            }
          } catch (error) { report(error); }
        };
        doc.addEventListener("pointerup", entry.onPointerUp, true);
      }
    }
  }

  function detach(reader) {
    const state = READERS.get(reader);
    if (!state) return;
    state.closed = true;
    READERS.delete(reader);
    state.observer?.disconnect();
    state.document?.removeEventListener("load", state.onLoad, true);
    state.window?.removeEventListener("unload", state.onUnload);
    for (const timer of state.timers.values()) state.window.clearTimeout(timer);
    state.timers.clear();
    state.pendingSource.clear();
    state.editMinWidth.clear();
    try { state.bridge?.restore(); } catch (error) { report(error); }
    for (const doc of state.documents.keys()) removeDocument(state, doc);
  }

  async function attach(reader) {
    if (!session || reader?._type !== "pdf" || READERS.has(reader)) return;
    const state = { reader, session, closed: false, documents: new Map(), timers: new Map(),
      pendingSource: new Set(), editMinWidth: new Map() };
    READERS.set(reader, state);
    try {
      await reader._initPromise;
      if (!active(state)) return;
      await reader._waitForReader();
      if (!active(state)) return;
      const win = reader._iframeWindow;
      const doc = win?.document;
      if (!doc?.head || !reader._internalReader) { detach(reader); return; }
      state.window = win;
      state.document = doc;
      const global = win.wrappedJSObject || win;
      state.bridge = global.Function("return (" + createBridge.toString() + ");")()(reader._internalReader);
      state.onLoad = () => scan(state);
      state.onUnload = () => detach(reader);
      doc.addEventListener("load", state.onLoad, true);
      win.addEventListener("unload", state.onUnload, { once: true });
      state.observer = new win.MutationObserver(() => scan(state));
      state.observer.observe(doc.documentElement, { childList: true, subtree: true });
      scan(state);
    } catch (error) {
      if (READERS.get(reader) === state) detach(reader);
      report(error);
    }
  }

  function onReaderEvent({ reader }) { void attach(reader); }
  function startup({ id }) {
    if (session) return;
    session = {};
    for (const event of EVENTS) Zotero.Reader.registerEventListener(event, onReaderEvent, id);
    session.notifierID = Zotero.Notifier.registerObserver({
      notify(event, type, ids) {
        if (type !== "tab") return;
        if (event === "add") {
          for (const tabID of ids) void attach(Zotero.Reader.getByTabID(tabID));
        } else if (event === "close") {
          for (const reader of READERS.keys()) if (ids.includes(reader.tabID)) detach(reader);
        }
      },
    }, ["tab"], "zotero-plugin-text-annotation-size");
    for (const reader of Zotero.Reader._readers || []) void attach(reader);
  }
  function shutdown() {
    if (!session) return;
    const { notifierID } = session;
    session = null;
    Zotero.Notifier.unregisterObserver(notifierID);
    for (const event of EVENTS) Zotero.Reader.unregisterEventListener(event, onReaderEvent);
    for (const reader of READERS.keys()) detach(reader);
  }
  return { startup, shutdown };
})();
