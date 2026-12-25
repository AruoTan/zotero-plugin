const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../src/features/text-annotation-size.js"), "utf8");

function harness(rotation = 0) {
  const scope = vm.createContext({});
  // Expose internal helpers only inside the test's private source copy.
  vm.runInContext(source.replace("return { startup, shutdown };", "return { startup, shutdown, createBridge, measure, ensureSourceHeight, restoreEditWidth, session: () => session };"), scope);
  vm.runInContext(`
    var doc = {}, changes = [];
    var annotation = { id: "A", type: "text", comment: "$x$", color: "#000000", sortIndex: "00000|000000|00300",
      position: { pageIndex: 0, fontSize: 14, rotation: ${rotation}, rects: [[200, 300, 400, 400]] } };
    var page = { viewport: { scale: 2, viewBox: [0, 0, 1000, 1000] } };
    var view = { _iframeWindow: { document: doc }, getPageByIndex: () => ({ originalPage: page }),
      adjustTextAnnotationPosition: a => ({ ...a.position, rects: [[200, 300, 500, 450]] }) };
    var manager = { _getAnnotationByID: id => id === annotation.id ? annotation : null,
      updateAnnotations(updates) {
        if (updates.some(update => update.position && !update.sortIndex)) {
          throw new Error("If updating 'position', 'sortIndex' has to be provided as well");
        }
        if (Object.getPrototypeOf(updates) !== Array.prototype) throw new Error("Wrong update array realm");
        if (Object.getPrototypeOf(updates[0]) !== Object.prototype) throw new Error("Wrong annotation realm");
        changes.push(updates); annotation.position = updates[0].position;
      } };
    var internal = { _annotationManager: manager, _primaryView: view };
    var bridge = ZoteroPluginTextAnnotationSize.createBridge(internal);
  `, scope);
  return {
    scope,
    info() { return JSON.parse(scope.bridge.get("A", scope.doc)); },
    request(extra = {}) {
      return JSON.stringify({ id: "A", comment: scope.annotation.comment,
        position: JSON.stringify(scope.annotation.position), width: 60, height: 30, ...extra });
    },
    resize(extra) { return scope.bridge.resize(this.request(extra), scope.doc); },
  };
}

function topLeft(rect, degrees) {
  const radians = degrees * Math.PI / 180;
  const x = -(rect[2] - rect[0]) / 2, y = (rect[3] - rect[1]) / 2;
  return [(rect[0] + rect[2]) / 2 + Math.cos(radians) * x - Math.sin(radians) * y,
    (rect[1] + rect[3]) / 2 + Math.sin(radians) * x + Math.cos(radians) * y];
}

test("fitting preserves the rendered top-left for arbitrary annotation rotations and writes only geometry", () => {
  for (const rotation of [0, 30, 90, 180, 270]) {
    const app = harness(rotation);
    const original = app.info().annotation;
    assert.equal(app.resize(), true);
    const next = app.info().annotation;
    const before = topLeft(original.position.rects[0], rotation);
    const after = topLeft(next.position.rects[0], rotation);
    assert.ok(before.every((value, i) => Math.abs(value - after[i]) < 0.002));
    assert.ok(Math.abs(next.position.rects[0][2] - next.position.rects[0][0] - 60) < 0.002);
    assert.ok(Math.abs(next.position.rects[0][3] - next.position.rects[0][1] - 30) < 0.002);
    assert.equal(next.comment, original.comment);
    assert.equal(next.color, original.color);
    assert.equal(next.position.fontSize, original.position.fontSize);
    assert.deepEqual(Object.keys(app.scope.changes[0][0]).sort(), ["id", "position", "sortIndex"]);
    assert.equal(app.scope.changes[0][0].sortIndex, original.sortIndex);
    assert.equal(app.resize(), false, "an already fitted position does not create another undo change");
  }
});

test("view scale and split-view lookup use the matching native page without PDF window globals", () => {
  const app = harness();
  assert.equal(app.info().scale, 2);
  app.scope.internal._primaryView = { _view: { _iframeWindow: { document: {} } } };
  app.scope.internal._secondaryView = { _view: app.scope.view };
  assert.equal(app.info().scale, 2);
  assert.equal(app.resize(), true);
});

test("manual resize detection observes only triggered Add Text resize actions in the matching PDF", () => {
  const app = harness();
  for (const type of ["resize", "moveAndDrag", "rotate", "selectText"]) {
    app.scope.view.action = { type, triggered: true, annotation: app.scope.annotation };
    assert.equal(app.scope.bridge.resizing(app.scope.doc), type === "resize" ? "A" : null);
  }
  app.scope.view.action = { type: "resize", triggered: false, annotation: app.scope.annotation };
  assert.equal(app.scope.bridge.resizing(app.scope.doc), null);
  app.scope.view.action.triggered = true;
  app.scope.annotation.type = "image";
  assert.equal(app.scope.bridge.resizing(app.scope.doc), null);
  app.scope.annotation.type = "text";
  assert.equal(app.scope.bridge.resizing({}), null);
});

test("stale content/positions, active pointer actions, invalid sizes, and read-only annotations never write", () => {
  for (const setup of [
    scope => { scope.annotation.comment = "changed"; },
    scope => { scope.annotation.position.rects[0][0] += 1; },
    scope => { scope.view.action = { type: "resize" }; },
    scope => { scope.annotation.readOnly = true; },
    scope => { scope.manager._readOnly = true; },
    scope => { scope.view._readOnly = true; },
    scope => { scope.annotation.type = "highlight"; },
  ]) {
    const app = harness(), request = app.request();
    setup(app.scope);
    assert.equal(app.scope.bridge.resize(request, app.scope.doc), false);
    assert.equal(app.scope.changes.length, 0);
  }
  for (const width of [0, -1, null, Infinity]) {
    const app = harness();
    assert.equal(app.resize({ width }), false);
    assert.equal(app.scope.changes.length, 0);
  }
});

test("re-entering editing restores native source dimensions and page-edge bounds stay on the page", () => {
  const app = harness();
  assert.equal(app.resize(), true);
  assert.equal(app.resize({ source: true }), true);
  assert.deepEqual(app.info().annotation.position.rects, [[200, 300, 500, 450]]);
  const edge = harness();
  edge.scope.page.viewport.viewBox = [250, 250, 450, 450];
  assert.equal(edge.resize(), true);
  const rect = edge.info().annotation.position.rects[0];
  assert.ok(rect[0] >= 250 && rect[1] >= 250 && rect[2] <= 450 && rect[3] <= 450);
});

test("unready native source measurements cannot save collapsed annotation rectangles", () => {
  const app = harness();
  app.scope.view.adjustTextAnnotationPosition = () => ({ rects: [[30, 600, 550, 600]] });
  assert.equal(app.resize({ source: true }), false);
  assert.equal(app.scope.changes.length, 0);
});

test("measure includes box-sizing padding/border, constrains inner width, and avoids growth drift", () => {
  const app = harness();
  function runMeasure({ preview = false, preserveWidth = false, scale = 1, rectWidth = 300,
    boundsWidth = 100, boundsHeight = 24, scrollWidth = boundsWidth,
    computed = {} }) {
    const probes = [];
    const doc = {
      defaultView: {
        getComputedStyle: () => ({
          boxSizing: "border-box", paddingLeft: "6px", paddingRight: "6px",
          paddingTop: "4px", paddingBottom: "4px",
          borderLeftWidth: "1px", borderRightWidth: "1px",
          borderTopWidth: "1px", borderBottomWidth: "1px",
          fontFamily: "ZoteroPluginHandwriting", fontSize: "14px", lineHeight: "normal",
          direction: "ltr", letterSpacing: "normal", overflowWrap: "break-word", wordBreak: "normal",
          ...computed,
        }),
      },
      createElement: () => ({
        style: { cssText: "" }, scrollWidth,
        getBoundingClientRect: () => ({ width: boundsWidth, height: boundsHeight }),
        remove() {},
      }),
      body: { appendChild(el) { probes.push(el); return el; } },
    };
    const previewEl = preview ? {
      classList: { contains: name => name === "zotero-plugin-math-preview" },
      getAttribute: attr => attr === "data-zotero-plugin-source-id" ? "A" : null,
      firstElementChild: { cloneNode: () => doc.createElement("div") },
    } : null;
    const node = {
      value: "$x^2$", ownerDocument: doc,
      parentElement: { parentElement: { children: previewEl ? [previewEl] : [] } },
    };
    const annotation = { id: "A", position: { fontSize: 14, rects: [[0, 0, rectWidth, 60]] } };
    const size = app.scope.ZoteroPluginTextAnnotationSize.measure(node, scale, annotation, preserveWidth);
    return { size, probe: probes[0] };
  }

  // MathJax preview includes padding (12px X, 8px Y) but not textarea border.
  const math = runMeasure({ preview: true, scale: 1, rectWidth: 300, boundsWidth: 100, boundsHeight: 24 });
  assert.match(math.probe.style.cssText, /max-width:288px;/);
  assert.equal(math.size.width, 114.5);
  assert.equal(math.size.height, 33);

  // Plain textarea includes both padding and border (14px X, 10px Y).
  const plain = runMeasure({ preview: false, scale: 1, rectWidth: 300, boundsWidth: 100, boundsHeight: 24 });
  assert.match(plain.probe.style.cssText, /max-width:286px;/);
  assert.equal(plain.size.width, 116.5);
  assert.equal(plain.size.height, 35);

  // Manual resize constrains probe to innerWidth and preserves outer rectWidth.
  const manual = runMeasure({ preview: true, preserveWidth: true, scale: 1, rectWidth: 200, boundsWidth: 188, boundsHeight: 48 });
  assert.match(manual.probe.style.cssText, /width:188px;max-width:188px;/);
  assert.equal(manual.size.width, 200);
  assert.equal(manual.size.height, 57);

  // Wrapped paragraphs near innerWidth never grow past rectWidth on blur.
  const wrapped = runMeasure({ preview: true, scale: 1, rectWidth: 200, boundsWidth: 187.5, boundsHeight: 48 });
  assert.equal(wrapped.size.width, 200);

  // Low zoom keeps at least 2 CSS pixels of horizontal slack without drifting far in PDF points.
  const zoomedOut = runMeasure({ preview: true, scale: 0.5, rectWidth: 300, boundsWidth: 50, boundsHeight: 12,
    computed: { paddingLeft: "3px", paddingRight: "3px", paddingTop: "2px", paddingBottom: "2px" } });
  assert.equal(zoomedOut.size.width, 116);
  assert.ok(Math.abs(zoomedOut.size.width - math.size.width) < 3);
});

test("ensureSourceHeight expands focused overflowing textareas without altering width", () => {
  const app = harness();
  app.scope.Zotero = { Reader: { _readers: [], registerEventListener() {}, unregisterEventListener() {} },
    Notifier: { registerObserver: () => 1, unregisterObserver() {} } };
  app.scope.ZoteroPluginTextAnnotationSize.startup({ id: "test" });
  const node = {
    clientHeight: 60, scrollHeight: 260,
    getAttribute: attr => attr === "data-id" ? "A" : null,
  };
  const doc = {
    activeElement: node,
    querySelectorAll: () => [node],
    defaultView: {
      getComputedStyle: () => ({ boxSizing: "border-box", borderTopWidth: "1px", borderBottomWidth: "1px" }),
    },
  };
  node.ownerDocument = doc;
  app.scope.doc = doc;
  app.scope.view._iframeWindow.document = doc;
  const state = {
    session: app.scope.ZoteroPluginTextAnnotationSize.session(), closed: false,
    documents: new Map([[doc, { sidebar: false }]]),
    bridge: app.scope.bridge,
  };
  assert.equal(app.scope.ZoteroPluginTextAnnotationSize.ensureSourceHeight(state, "A"), true);
  const rect = app.info().annotation.position.rects[0];
  assert.equal(Math.round(rect[2] - rect[0]), 200, "width stays unchanged");
  assert.equal(rect[3] - rect[1], 133, "height expands to (scrollHeight + borderY) / scale + extraY");
  // Non-overflowing and unfocused textareas must not write.
  node.scrollHeight = 60;
  assert.equal(app.scope.ZoteroPluginTextAnnotationSize.ensureSourceHeight(state, "A"), false);
  node.scrollHeight = 300;
  doc.activeElement = null;
  assert.equal(app.scope.ZoteroPluginTextAnnotationSize.ensureSourceHeight(state, "A"), false);
  app.scope.ZoteroPluginTextAnnotationSize.shutdown();
});

test("restoreEditWidth restores pre-newline width when native input shrinks a focused box", () => {
  const app = harness();
  app.scope.Zotero = { Reader: { _readers: [], registerEventListener() {}, unregisterEventListener() {} },
    Notifier: { registerObserver: () => 1, unregisterObserver() {} } };
  app.scope.ZoteroPluginTextAnnotationSize.startup({ id: "test" });
  const node = {
    value: "这是一段测试文字\n",
    getAttribute: attr => attr === "data-id" ? "A" : null,
  };
  const doc = {
    activeElement: node,
    querySelectorAll: () => [node],
    createElement: () => ({
      style: { cssText: "" },
      getBoundingClientRect: () => ({ width: 200, height: 96 }),
      remove() {},
    }),
    body: { appendChild(el) { return el; } },
    defaultView: {
      getComputedStyle: () => ({
        boxSizing: "border-box", paddingLeft: "6px", paddingRight: "6px",
        paddingTop: "4px", paddingBottom: "4px",
        borderLeftWidth: "1px", borderRightWidth: "1px",
        borderTopWidth: "1px", borderBottomWidth: "1px",
        fontFamily: "ZoteroPluginHandwriting", fontSize: "14px", lineHeight: "normal",
        direction: "ltr", overflowWrap: "break-word", wordBreak: "normal",
      }),
    },
  };
  node.ownerDocument = doc;
  app.scope.doc = doc;
  app.scope.view._iframeWindow.document = doc;
  // Simulate native input shrinking rect width from 240pt down to 200pt after Enter.
  const state = {
    session: app.scope.ZoteroPluginTextAnnotationSize.session(), closed: false,
    documents: new Map([[doc, { sidebar: false }]]),
    bridge: app.scope.bridge,
    editMinWidth: new Map([["A", 240]]),
  };
  assert.equal(app.scope.ZoteroPluginTextAnnotationSize.restoreEditWidth(state, "A"), true);
  const rect = app.info().annotation.position.rects[0];
  assert.equal(Math.round(rect[2] - rect[0]), 240, "width is restored to pre-newline width");
  // Already at minWidth -> no further writes.
  assert.equal(app.scope.ZoteroPluginTextAnnotationSize.restoreEditWidth(state, "A"), false);
  app.scope.ZoteroPluginTextAnnotationSize.shutdown();
});

test("adjustTextAnnotationPosition wrapper prevents width shrinking on multiline comments and restores cleanly", () => {
  const app = harness();
  const calls = [];
  const original = (a, opts) => {
    calls.push(opts);
    const r = a.position.rects[0];
    if (opts?.adjustSingleLineWidth === false) {
      return { ...a.position, rects: [[r[0], r[1] - 20, r[2], r[3]]] };
    }
    // Simulate native shrinking width from 200 to 170 on newline.
    return { ...a.position, rects: [[r[0], r[1] - 20, r[0] + 170, r[3]]] };
  };
  app.scope.view.adjustTextAnnotationPosition = original;
  app.scope.bridge = app.scope.ZoteroPluginTextAnnotationSize.createBridge(app.scope.internal);
  assert.notEqual(app.scope.view.adjustTextAnnotationPosition, original);

  // Single-line comments keep native shrinking behavior.
  const single = app.scope.view.adjustTextAnnotationPosition(
    { ...app.scope.annotation, comment: "short" }, { adjustSingleLineWidth: true });
  assert.equal(single.rects[0][2] - single.rects[0][0], 170);

  // Multiline comments re-run with adjustSingleLineWidth: false to preserve oldWidth (200).
  const multi = app.scope.view.adjustTextAnnotationPosition(
    { ...app.scope.annotation, comment: "这是一段测试文字\n" }, { adjustSingleLineWidth: true });
  assert.equal(multi.rects[0][2] - multi.rects[0][0], 200);
  assert.equal(calls.at(-1).adjustSingleLineWidth, false);

  // Restoring bridge restores the original method descriptor.
  app.scope.bridge.restore();
  assert.equal(app.scope.view.adjustTextAnnotationPosition, original);
});
