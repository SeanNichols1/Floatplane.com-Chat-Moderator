// Tests for the extension. Run in this folder with:  node --test
// They run the real scripts on a small imitation of the page and of chrome.*, so they need nothing but Node.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file));
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };

// ---- a clock that only moves when a test says so ----
class Clock {
  now = 0; timers = new Map(); nextId = 1;
  add = (fn, ms, every) => { this.timers.set(this.nextId, { fn, at: this.now + ms, every }); return this.nextId++; };
  api = {
    setTimeout: (fn, ms = 0) => this.add(fn, ms),
    setInterval: (fn, ms) => this.add(fn, ms, ms),
    clearTimeout: (id) => this.timers.delete(id),
    clearInterval: (id) => this.timers.delete(id),
  };
  async pass(ms) {
    const end = this.now + ms;
    await settle();
    for (;;) {
      const [id, t] = [...this.timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!t) break;
      this.now = t.at;
      if (t.every) t.at += t.every; else this.timers.delete(id);
      t.fn();
      await settle();
    }
    this.now = end;
  }
}

// ---- just enough of a page: elements, the few kinds of selector the scripts use, and change reports ----
class El {
  constructor(page, className = "", attrs = {}) {
    Object.assign(this, { page, className, attrs, style: {}, children: [], parentElement: null, text: "", value: "", listeners: {} });
    this.classList = { add() {}, remove() {} };
  }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.children = []; this.text = v; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { this.children.push(c); c.parentElement = this; this.page.changed({ type: "childList", target: this, addedNodes: [c], removedNodes: [] }); return c; }
  remove() { const p = this.parentElement; p.children.splice(p.children.indexOf(this), 1); this.parentElement = null; this.page.changed({ type: "childList", target: p, addedNodes: [], removedNodes: [this] }); }
  contains(el) { for (; el; el = el.parentElement) if (el === this) return true; return false; }
  matches(selector) {
    return selector.split(",").some((s) => {
      const [, kind, value] = /^\s*(\[class\*=|\[title=|\.)"?([^"\]]+)"?\]?\s*$/.exec(s);
      if (kind === ".") return this.className.split(" ").includes(value);
      return kind === "[title=" ? this.attrs.title === value : this.className.includes(value);
    });
  }
  querySelectorAll(s) { return this.children.flatMap((c) => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  closest(s) { for (let el = this; el; el = el.parentElement) if (el.matches(s)) return el; return null; }
  setClass(c) { this.className = c; this.page.changed({ type: "attributes", target: this }); }
  get offsetParent() { return this.page.body; }
  getClientRects() { return [{}]; }
  dispatchEvent() { this.click(); }
  scrollTo() {}
  addEventListener(type, fn) { this.listeners[type] = fn; }
  click() { const e = {}; if (this.onclick) this.onclick(e); if (this.listeners.click) this.listeners.click(e); }
}

class Page {
  constructor() { this.observers = new Set(); this.body = new El(this); this.input = {}; }
  // something the user does on the page
  user(type, target, event = {}) { this.input[type]({ target, ...event }); }
  changed(record) { for (const o of this.observers) if (o.root.contains(record.target)) o.report(record); }
  globals() {
    const page = this;
    class MutationObserver {
      constructor(cb) { this.cb = cb; this.records = []; }
      observe(root, options) { this.root = root; this.options = options; page.observers.add(this); }
      disconnect() { page.observers.delete(this); }
      report(record) {
        if (!this.options[record.type]) return;
        if (this.records.push(record) === 1) queueMicrotask(() => this.cb(this.records.splice(0)));
      }
    }
    const document = {
      documentElement: new El(page),
      addEventListener: (type, fn) => { page.input[type] = fn; },
      querySelector: (s) => page.body.querySelector(s),
      createElement: () => new El(page),
    };
    return { MutationObserver, HTMLElement: El, Element: El, MouseEvent: class {}, window: {}, document, console };
  }
}

// ---- the browser: one storage shared by the pages and the popup ----
class Browser {
  constructor(data = {}) { this.data = data; this.listeners = []; this.clock = new Clock(); this.tabs = []; this.reloaded = []; }
  chrome() {
    const copy = (x) => JSON.parse(JSON.stringify(x));
    return {
      runtime: {},
      storage: {
        local: {
          get: (keys, cb) => setImmediate(() => cb(copy(Object.fromEntries(keys.filter((k) => k in this.data).map((k) => [k, this.data[k]]))))),
          set: (values, cb) => setImmediate(() => {
            const changes = {};
            for (const [k, v] of Object.entries(copy(values))) {
              if (JSON.stringify(this.data[k]) !== JSON.stringify(v)) changes[k] = { newValue: v };
              this.data[k] = v;
            }
            if (Object.keys(changes).length) for (const fn of this.listeners) fn(changes, "local");
            if (cb) cb();
          }),
        },
        onChanged: { addListener: (fn) => this.listeners.push(fn) },
      },
      tabs: {
        query: (q, cb) => {
          const found = this.tabs.filter((t) => (!q.active || t.active) && (!q.currentWindow || t.windowId === 1) && (!q.url || t.floatplane));
          return cb ? void setImmediate(() => cb(found)) : Promise.resolve(found);
        },
        reload: (id, options, cb) => { this.reloaded.push(id); setImmediate(cb); },
      },
    };
  }
  // a floatplane.com page with the content script in it
  async openPage(chat) {
    const page = new Page();
    if (chat) page.body.appendChild(chat.on(page));
    vm.runInNewContext(read("content-scripts/hide-blocked.js").toString(), { ...page.globals(), ...this.clock.api, Date: { now: () => this.clock.now }, chrome: this.chrome() });
    await this.clock.pass(1000);
    return page;
  }
  async openPopup({ cookies = true } = {}) {
    const page = new Page(), globals = page.globals(), ids = {}, jar = {};
    for (const [, id] of read("hello.html").toString().matchAll(/ id="(\w+)"/g)) ids[id] = new El(page);
    let ready;
    globals.document.getElementById = (id) => ids[id];
    globals.document.addEventListener = (type, fn) => { ready = fn; };
    Object.defineProperty(globals.document, "cookie", {
      get: () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "),
      set: (c) => { const [, k, v] = /^(\w+)=([^;]*)/.exec(c); if (cookies) jar[k] = v; },
    });
    vm.runInNewContext(read("controls.js").toString(), { ...globals, ...this.clock.api, chrome: this.chrome(), confirm: () => true });
    await ready();
    const rows = () => ids.blockList.children;
    return {
      staffButton: () => ids.btnStaffToggle.textContent,
      note: () => ids.statusNote.textContent,
      toggleStaff: async () => { ids.btnStaffToggle.click(); await this.clock.pass(500); },
      reload: async () => { ids.btnReload.click(); await settle(); },
      add: async (name) => { ids.blockInput.value = name; ids.btnAddBlock.click(); await settle(); },
      remove: async (row) => { rows()[row].children[0].click(); await settle(); },
      names: () => rows().map((li) => li.text),
    };
  }
}

// ---- a chat with the markup that the comments in hide-blocked.js describe ----
class Chat {
  constructor(listClass = "_list_1") { this.listClass = listClass; this.waiting = []; }
  on(page) {
    this.page = page;
    this.wrapper = new El(page, "live-chat-wrapper");
    this.list = this.wrapper.appendChild(new El(page, this.listClass));
    for (const args of this.waiting) this.say(...args);
    return this.wrapper;
  }
  say(name, { staff = false } = {}) {
    if (!this.page) { this.waiting.push([name, { staff }]); return this; }
    const row = new El(this.page, "_chatMessage_1");
    if (staff) row.appendChild(new El(this.page, "_userBadge_1", { title: "Channel Moderator" }));
    row.appendChild(new El(this.page, "_chatUsername_1")).text = name;
    this.list.appendChild(row);
    return this;
  }
  rename(row, name) {
    const el = this.list.children[row].querySelector('[class*="chatUsername"]');
    el.text = name;
    this.page.changed({ type: "characterData", target: { parentElement: el } });
  }
  // the note that explains an empty chat (drawn with CSS)
  note() { return this.wrapper.getAttribute("data-no-staff-messages") !== null; }
  visible() {
    const shown = (el) => !el || (el.style.display !== "none" && shown(el.parentElement));
    return this.list.children.filter(shown).map((row) => row.textContent);
  }
}

const STAFF = { staff: true };

test("a blocked person is hidden, before and after the page is up", async () => {
  const b = new Browser({ block_list: ["Troll"] }), chat = new Chat().say("troll").say("anna");
  await b.openPage(chat);
  chat.say("TROLL").say("ben");
  await settle();
  assert.deepStrictEqual(chat.visible(), ["anna", "ben"]);
});

test("a stream opened long after the page loaded is filtered", async () => {
  const b = new Browser({ block_list: ["troll"] }), page = await b.openPage(), chat = new Chat().say("troll").say("anna");
  await b.clock.pass(60000);
  page.body.appendChild(chat.on(page));
  await b.clock.pass(1000);
  chat.say("troll");
  await settle();
  assert.deepStrictEqual(chat.visible(), ["anna"]);
});

test("moving from one stream to another keeps filtering", async () => {
  const b = new Browser({ block_list: ["troll"] }), first = new Chat().say("troll"), second = new Chat().say("troll").say("ben");
  const page = await b.openPage(first);
  first.wrapper.remove();
  page.body.appendChild(second.on(page));
  await b.clock.pass(1000);
  second.say("troll");
  await settle();
  assert.deepStrictEqual(second.visible(), ["ben"]);
});

test("a row that is re-used for another person is checked again", async () => {
  const b = new Browser({ block_list: ["troll"] }), chat = new Chat().say("anna").say("troll");
  await b.openPage(chat);
  chat.rename(0, "troll");
  chat.rename(1, "ben");
  await settle();
  assert.deepStrictEqual(chat.visible(), ["ben"]);
});

test("blocking one person never hides the whole list", async () => {
  const b = new Browser({ block_list: ["troll"] }), chat = new Chat("_chatMessages_1").say("troll");
  await b.openPage(chat);
  assert.notStrictEqual(chat.list.style.display, "none"); // not even while that person is the only one in it
  chat.say("anna");
  await settle();
  assert.deepStrictEqual(chat.visible(), ["anna"]);
  await (await b.openPopup()).add("ben"); // looks at the whole list again
  assert.deepStrictEqual(chat.visible(), ["anna"]);
});

test("staff only: stays on, with a note in the chat until somebody from staff writes", async () => {
  const b = new Browser(), chat = new Chat().say("anna");
  await b.openPage(chat);
  const popup = await b.openPopup();
  assert.strictEqual(chat.note(), false);
  await popup.toggleStaff();
  chat.say("ben");
  await b.clock.pass(1000);
  assert.strictEqual(popup.staffButton(), "Staff Messages Only: On");
  assert.deepStrictEqual([chat.visible(), chat.note()], [[], true]);
  chat.say("mod", STAFF).say("cara");
  await b.clock.pass(1000);
  assert.deepStrictEqual([chat.visible(), chat.note()], [["mod"], false]);
  chat.list.children[2].remove();
  await settle();
  assert.strictEqual(chat.note(), true);
  await popup.toggleStaff();
  assert.deepStrictEqual([chat.visible(), chat.note()], [["anna", "ben", "cara"], false]);
});

test("staff only: a page without a chat doesn't switch it off", async () => {
  const b = new Browser(), chat = new Chat().say("mod", STAFF).say("anna");
  await b.openPage();
  await b.openPage(chat);
  const popup = await b.openPopup();
  await popup.toggleStaff();
  assert.strictEqual(popup.staffButton(), "Staff Messages Only: On");
  assert.deepStrictEqual(chat.visible(), ["mod"]);
  chat.say("ben"); // and neither does leaving the stream
  await settle();
  chat.wrapper.remove();
  await b.clock.pass(1000);
  assert.strictEqual(b.data.staff_filter_on, true);
});

test("the chat keeps following new messages, unless the user scrolls up", async () => {
  const b = new Browser(), chat = new Chat(), page = await b.openPage(chat);
  const button = chat.wrapper.appendChild(new El(page, "_scrollButton_1 _buttonHidden_1"));
  let presses = 0;
  button.onclick = () => { presses++; button.setClass("_scrollButton_1 _buttonHidden_1"); };
  const stops = async () => { presses = 0; button.setClass("_scrollButton_1"); await settle(); return presses === 0; };
  assert.strictEqual(await stops(), false);
  page.user("wheel", chat.list, { deltaY: 100 }); // down
  page.user("wheel", page.body, { deltaY: -100 }); // not in the chat
  assert.strictEqual(await stops(), false);
  page.user("wheel", chat.list, { deltaY: -100 });
  assert.strictEqual(await stops(), true);
  await b.clock.pass(5000);
  page.user("pointerdown", chat.list); // holds the scroll bar for a while
  await b.clock.pass(5000);
  assert.strictEqual(await stops(), true);
  page.user("pointermove", page.body, { buttons: 0 });
  assert.strictEqual(await stops(), false);
});

test('"@Name" blocks Name', async () => {
  const b = new Browser(), chat = new Chat().say("Troll").say("anna");
  await b.openPage(chat);
  await (await b.openPopup()).add("@Troll");
  assert.deepStrictEqual(chat.visible(), ["anna"]);
});

test("block list: a name is listed once, and Remove unblocks it", async () => {
  const b = new Browser({ block_list: ["old", "OLD"] }), popup = await b.openPopup();
  for (const name of ["troll", "Troll ", "@troll"]) await popup.add(name);
  assert.deepStrictEqual(popup.names(), ["old", "OLD", "troll"]);
  await popup.remove(0);
  assert.deepStrictEqual(b.data.block_list, ["troll"]);
});

test("block list: Remove takes away the name on its own row", async () => {
  const b = new Browser({ block_list: ["one", "two", "three", "four"] }), popup = await b.openPopup(), otherWindow = await b.openPopup();
  await popup.remove(0);
  assert.deepStrictEqual(b.data.block_list, ["two", "three", "four"]);
  await otherWindow.remove(2); // still shows all four
  assert.deepStrictEqual(b.data.block_list, ["two", "four"]);
});

test("block list: every quick click on Remove counts, and a double-click takes away one name", async () => {
  const b = new Browser({ block_list: ["one", "two", "three", "four"] }), popup = await b.openPopup();
  await Promise.all([popup.remove(0), popup.remove(1), popup.remove(3)]);
  await settle();
  assert.deepStrictEqual(b.data.block_list, ["three"]);
  assert.deepStrictEqual(popup.names(), ["one", "two", "three", "four"]); // no row moved under the pointer
  await popup.add("five");
  assert.deepStrictEqual(popup.names(), ["three", "five"]);
});

test("staff button is right when cookies are blocked", async () => {
  const b = new Browser(), chat = new Chat().say("mod", STAFF).say("anna");
  await b.openPage(chat);
  const popup = await b.openPopup({ cookies: false });
  await popup.toggleStaff();
  assert.strictEqual(popup.staffButton(), "Staff Messages Only: On");
  await popup.toggleStaff();
  assert.strictEqual(popup.staffButton(), "Staff Messages Only: Off");
  assert.deepStrictEqual(chat.visible(), ["mod", "anna"]);
});

test("Reload reloads the floatplane tab in view, or else the first one", async () => {
  const b = new Browser(), popup = await b.openPopup();
  b.tabs = [
    { id: 1, windowId: 2, active: true, floatplane: true },
    { id: 2, windowId: 1, active: false, floatplane: true },
    { id: 3, windowId: 1, active: true, floatplane: true },
  ];
  await popup.reload();
  b.tabs[2].floatplane = false;
  await popup.reload();
  assert.deepStrictEqual(b.reloaded, [3, 1]);
});

test("every script and page is valid UTF-8", () => {
  for (const file of ["controls.js", "hello.html", "manifest.json", "content-scripts/hide-blocked.js"]) {
    assert.doesNotThrow(() => new TextDecoder("utf-8", { fatal: true }).decode(read(file)), file);
  }
});
