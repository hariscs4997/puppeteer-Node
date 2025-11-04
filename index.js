import express from "express";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import puppeteer from "puppeteer";
import { WebSocketServer } from "ws";
import cors from "cors";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors()); // Enable CORS for all routes
app.use(express.json());

/** ---- Config ---- */
const TEST_URL = "https://www.selenium.dev/selenium/web/web-form.html";

// --- streaming state ---
let wss;                     // WebSocket server
let viewers = new Set();     // connected clients
let cdp = null;              // CDP session bound to current Puppeteer page
let screencastOn = false;

wss = new WebSocketServer({ noServer: true });


/** Start server */
const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
  console.log(`POST /start  → opens browser at W3Schools TryIt form`);
  console.log(`POST /stop   → closes and saves steps.json`);
  console.log(`POST /replay → replays saved steps`);
});

server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/stream/ws") return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    viewers.add(ws);

    // send initial viewport so the client can scale its canvas
    if (page?.viewport()) {
      const { width, height } = page.viewport();
      ws.send(JSON.stringify({ type: "meta", viewport: { width, height } }));
    }

    ws.on("close", () => viewers.delete(ws));

    ws.on("message", async (raw) => {
      if (!cdp) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "mouse") {
          await cdp.send("Input.dispatchMouseEvent", {
            type: mapMouseKind(msg.kind),
            x: msg.x, y: msg.y,
            button: msg.button || "left",
            clickCount: msg.kind === "doubleClick" ? 2 : 1,
          });
        } else if (msg.type === "wheel") {
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: msg.x, y: msg.y,
            deltaX: msg.deltaX || 0, deltaY: msg.deltaY || 0,
          });
        } else if (msg.type === "key") {
          await cdp.send("Input.dispatchKeyEvent", {
            type: msg.kind === "down" ? "keyDown" : "keyUp",
            key: msg.key,
            text: msg.text || undefined,
          });
        }
      } catch (e) {
        console.error("WS message error:", e);
      }
    });
  });
});

function mapMouseKind(kind) {
  if (kind === "move") return "mouseMoved";
  if (kind === "down") return "mousePressed";
  if (kind === "up") return "mouseReleased";
  if (kind === "doubleClick") return "mousePressed";
  return "mouseMoved";
}

// Steps are saved here
const STEPS_FILE = path.join(__dirname, "steps.json");

/** ---- Runtime state ---- */
let browser = null;
let page = null;
let steps = [];
let startedUrl = TEST_URL;

/** Utility: persist steps to disk */
async function saveSteps() {
  const pretty = JSON.stringify(steps, null, 2);
  await fs.writeFile(STEPS_FILE, pretty, "utf-8");
}

/** Build a simple, robust-ish selector */
function selectorScript() {
  // runs in page/frame context
  return `
(() => {
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 6) {
      let sel = cur.nodeName.toLowerCase();
      if (cur.getAttribute('name')) {
        sel += '[name="' + CSS.escape(cur.getAttribute('name')) + '"]';
        parts.unshift(sel);
        break;
      }
      if (cur.classList && cur.classList.length) {
        const cls = Array.from(cur.classList).slice(0,2).map(c => CSS.escape(c)).join('.');
        if (cls) sel += '.' + cls;
      }
      if (cur.parentElement) {
        const sibs = Array.from(cur.parentElement.children)
          .filter(n => n.nodeName === cur.nodeName);
        if (sibs.length > 1) {
          sel += ':nth-of-type(' + (sibs.indexOf(cur)+1) + ')';
        }
      }
      parts.unshift(sel);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function selectorFor(el) {
    if (!el) return '';
    if (el.id) return '#' + CSS.escape(el.id);
    if (el.getAttribute('name')) return '[name="' + CSS.escape(el.getAttribute('name')) + '"]';
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph) return 'input[placeholder="' + CSS.escape(ph) + '"]';
    return cssPath(el);
  }

  window.__buildSelector = selectorFor;
})();
`;
}

/** Inject recorder into a frame (click + input) */
async function attachRecorderToFrame(frame) {
  try {
    // define bridge back to Node
    await frame.exposeFunction("__recordStep", (step) => {
      steps.push(step);
      console.log("🟢 Recorded:", step);
    });

    // helper to build selector
    await frame.evaluate(selectorScript());

    // add listeners
    await frame.evaluate(() => {
      const frameName = window.name || null;

      function onClick(e) {
        const el = e.target;
        // @ts-ignore
        const selector = window.__buildSelector ? window.__buildSelector(el) : '';
        // Capture simple submit detection
        const isSubmit = (el.tagName === 'INPUT' && el.type === 'submit') ||
                         (el.tagName === 'BUTTON' && (el.type === 'submit' || el.getAttribute('type') === 'submit'));
        const step = {
          type: isSubmit ? 'submit' : 'click',
          selector,
          frameName,
          url: location.href,
          ts: Date.now()
        };
        // @ts-ignore
        window.__recordStep(step);
      }

      function onInput(e) {
        const el = e.target;
        if (!('value' in el)) return;
        // @ts-ignore
        const selector = window.__buildSelector ? window.__buildSelector(el) : '';
        const step = {
          type: 'input',
          selector,
          value: el.value,
          frameName,
          url: location.href,
          ts: Date.now()
        };
        // @ts-ignore
        window.__recordStep(step);
      }

      document.addEventListener('click', onClick, true);
      document.addEventListener('input', onInput, true);
      document.addEventListener('change', onInput, true);
    });
  } catch (e) {
    // Some frames (cross-origin) may not be accessible; that's OK.
    console.warn("Recorder injection failed on a frame:", e.message);
  }
}

/** Attach recorder to existing + future frames */
async function attachRecorder(page) {
  // current frames
  await Promise.all(page.frames().map(attachRecorderToFrame));

  // future frames
  page.on("frameattached", async (frame) => {
    await attachRecorderToFrame(frame);
  });
  page.on("framenavigated", async (frame) => {
    await attachRecorderToFrame(frame);
  });
}

async function startScreencastFor(p) {
  // stop any previous screencast
  if (screencastOn && cdp) {
    try { await cdp.send("Page.stopScreencast"); } catch {}
    screencastOn = false;
  }

  // bind CDP to the given page
  cdp = await p.target().createCDPSession();
  await cdp.send("Page.enable");

  const vp = p.viewport() || { width: 1280, height: 800 };
  for (const ws of viewers) {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "meta", viewport: vp }));
  }

  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 65, everyNthFrame: 1 });
  screencastOn = true;

  cdp.on("Page.screencastFrame", async ({ data, sessionId }) => {
    const buf = Buffer.from(data, "base64");
    for (const ws of viewers) {
      if (ws.readyState === 1) ws.send(buf, { binary: true });
    }
    await cdp.send("Page.screencastFrameAck", { sessionId });
  });
}
/** ---- Routes ---- */

/** Start: open browser, inject recorder */
app.post("/start", async (req, res) => {
  try {
    if (browser) return res.status(400).json({ error: "Session already running. Call /stop first." });

    browser = await puppeteer.launch({
      headless: false,
      defaultViewport: { width: 1280, height: 800 },
      args: ["--window-size=1280,800"],
    });
    page = await browser.newPage();
    steps = [];

    await page.goto(TEST_URL, { waitUntil: "domcontentloaded" });

    // expose bridge to Node ONCE
    await page.exposeFunction("__recordStep", (step) => {
      steps.push(step);
      console.log("🟢 Recorded:", step);
    });
    
    // --- STREAMING: start screencast on the same Puppeteer page ---
    await startScreencastFor(page);


    // install the debounced recorder (no per-keystroke spam)
    await page.evaluate(() => {
      if (window.__recorderInstalled) return;
      window.__recorderInstalled = true;

  // ---------- selector helper ----------
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 6) {
      let sel = cur.nodeName.toLowerCase();
      const name = cur.getAttribute && cur.getAttribute("name");
      if (name) { sel += `[name="${CSS.escape(name)}"]`; parts.unshift(sel); break; }
      const clsList = (cur.classList && cur.classList.value) ? cur.classList.value.split(" ").filter(Boolean).slice(0,2) : [];
      if (clsList.length) sel += "." + clsList.map(c => CSS.escape(c)).join(".");
      const p = cur.parentElement;
      if (p) {
        const sibs = Array.from(p.children).filter(n => n.nodeName === cur.nodeName);
        if (sibs.length > 1) sel += `:nth-of-type(${sibs.indexOf(cur)+1})`;
      }
      parts.unshift(sel);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }
  window.__buildSelector = (el) => {
    if (!el) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const name = el.getAttribute && el.getAttribute("name");
    if (name) return `[name="${CSS.escape(name)}"]`;
    const ph = el.getAttribute && el.getAttribute("placeholder");
    if (ph) return `input[placeholder="${CSS.escape(ph)}"]`;
    return cssPath(el);
  };

  // ---------- helpers ----------
  function record(step) {
    window.__recordStep(step);
  }
  const now = () => Date.now();
  function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  // ---------- FILL aggregation ----------
  const BUCKET_MS = 500;
  const pending = new Map(); // selector -> { value, timer, secure }

  function flush(selector) {
    if (!selector) return;
    const item = pending.get(selector);
    if (!item) return;
    pending.delete(selector);
    record({
      type: "fill",
      selector,
      value: item.secure ? "••••••" : item.value,
      secure: !!item.secure,
      url: location.href,
      ts: now(),
    });
  }
  function schedule(selector) {
    const item = pending.get(selector);
    if (!item) return;
    clearTimeout(item.timer);
    item.timer = setTimeout(() => flush(selector), BUCKET_MS);
  }
  function handleTextLikeChange(el) {
    if (!el) return;
    const tag = el.tagName;
    const type = (el.getAttribute && el.getAttribute("type") || "").toLowerCase();
    const texty =
      (tag === "INPUT" && !["button","submit","checkbox","radio","file","image","color","range","hidden"].includes(type)) ||
      tag === "TEXTAREA" || el.isContentEditable;
    if (!texty) return;

    const selector = window.__buildSelector(el);
    if (!selector) return;

    const secure = type === "password";
    const cur = pending.get(selector) || { value: "", timer: null, secure };
    cur.value = (el.value != null ? el.value : (el.textContent != null ? el.textContent : ""));
    cur.secure = secure || cur.secure;
    pending.set(selector, cur);
    schedule(selector);
  }

  // ---------- SELECT / CHECKBOX / RADIO ----------
  function handleSelect(el) {
    const selector = window.__buildSelector(el);
    if (!selector) return;
    const values = Array.from(el.selectedOptions || []).map(o => o.value);
    record({ type: "select", selector, values, url: location.href, ts: now() });
  }
  function handleCheckboxRadio(el) {
    const selector = window.__buildSelector(el);
    if (!selector) return;
    const checked = !!el.checked;
    const control = el.type === "radio" ? "radio" : "checkbox";
    record({ type: checked ? "check" : "uncheck", control, selector, url: location.href, ts: now() });
  }

  // ---------- SCROLL (window + elements) ----------
  const sendWindowScroll = debounce(() => {
    record({ type: "scroll", target: "window", x: window.scrollX, y: window.scrollY, url: location.href, ts: now() });
  }, 200);
  window.addEventListener("scroll", sendWindowScroll, true);

  const sendElementScroll = debounce((el) => {
    const selector = window.__buildSelector(el);
    if (!selector) return;
    record({
      type: "scroll", target: "element", selector,
      x: el.scrollLeft || 0, y: el.scrollTop || 0,
      url: location.href, ts: now()
    });
  }, 200);
  document.addEventListener("scroll", (e) => {
    const t = e.target;
    if (t && t !== document && t !== document.body && t !== window) sendElementScroll(t);
  }, true);

  // ---------- NAVIGATION (SPA) ----------
  function recordNav(reason) {
    record({ type: "navigate", url: location.href, reason, ts: now() });
  }
  const _push = history.pushState.bind(history);
  const _replace = history.replaceState.bind(history);
  history.pushState = function() { const r = _push.apply(history, arguments); recordNav("pushState"); return r; };
  history.replaceState = function() { const r = _replace.apply(history, arguments); recordNav("replaceState"); return r; };
  window.addEventListener("popstate", () => recordNav("popstate"));
  window.addEventListener("hashchange", () => recordNav("hashchange"));

  
  // ---------- RESIZE ----------
  const sendResize = debounce(() => {
    record({ type: "resize", width: window.innerWidth, height: window.innerHeight, ts: now() });
  }, 200);
  window.addEventListener("resize", sendResize);

  // ---------- CLIPBOARD / PASTE ----------
  document.addEventListener("paste", (e) => {
    const t = e.target;
    const selector = window.__buildSelector(t);
    const text = (e.clipboardData && e.clipboardData.getData("text/plain")) || "";
    if (selector && text) {
      handleTextLikeChange(t);
      record({ type: "paste", selector, text, url: location.href, ts: now() });
    }
  }, true);

  // ---------- MOUSE + SUBMIT + CONTEXTMENU + DBLCLICK ----------
  function clickLike(type, e) {
    const el = e.target;
    const selector = window.__buildSelector(el);
    const isSubmit =
      (el && el.tagName === "INPUT" && el.type === "submit") ||
      (el && el.tagName === "BUTTON" && ((el.getAttribute("type") || "").toLowerCase() === "submit"));
    if (isSubmit && type === "click") {
      Array.from(pending.keys()).forEach(flush); // flush fills before submit
      record({ type: "submit", selector, url: location.href, ts: now() });
    } else {
      record({ type, selector, url: location.href, ts: now() });
    }
  }
  document.addEventListener("click",       (e) => clickLike("click", e),       true);
  document.addEventListener("dblclick",    (e) => clickLike("dblclick", e),    true);
  document.addEventListener("contextmenu", (e) => clickLike("contextmenu", e), true);

  // ---------- INPUT / CHANGE / FOCUS / BLUR ----------
  document.addEventListener("input",  (e) => handleTextLikeChange(e.target), true);
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (!t) return;
    if (t.tagName === "SELECT") return handleSelect(t);
    if (t.tagName === "INPUT" && (t.type === "checkbox" || t.type === "radio")) return handleCheckboxRadio(t);
    handleTextLikeChange(t);
  }, true);
  document.addEventListener("focus", (e) => {
    const selector = window.__buildSelector(e.target);
    record({ type: "focus", selector, url: location.href, ts: now() });
  }, true);
  // document.addEventListener("blur", (e) => {
  //   const selector = window.__buildSelector(e.target);
  //   flush(selector);
  //   record({ type: "blur", selector, url: location.href, ts: now() });
  // }, true);

  // ---------- KEYBOARD ----------
// helpers inside page.evaluate
function isTextLike(el) {
  if (!el) return false;
  const tag = el.tagName;
  const type = (el.getAttribute && el.getAttribute("type") || "").toLowerCase();
  return (tag === "INPUT" && !["button","submit","checkbox","radio","file","image","color","range","hidden"].includes(type))
      || tag === "TEXTAREA"
      || el.isContentEditable;
}
function isShortcutKey(e) {
  // capture only non-text intent or combos
  if (e.ctrlKey || e.metaKey || e.altKey) return true;             // Cmd/Ctrl/Alt combos
  return ["Enter","Tab","Escape","Esc","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","PageUp","PageDown","Home","End"].includes(e.key);
}

// Replace your existing key handlers with this:
document.addEventListener("keydown", (e) => {
  const sel = window.__buildSelector(e.target);
  // flush pending fill when user confirms/advances
  if (e.key === "Enter" && isTextLike(e.target)) {
    flush(sel);
  }
  // Skip per-char keys while typing into text fields — the fill aggregator will capture final value.
  if (isTextLike(e.target) && !isShortcutKey(e)) return;

  // Otherwise record shortcut/hotkey (or keys on non-text elements)
  window.__recordStep({
    type: "key",
    kind: "down",
    key: e.key,
    code: e.code,
    ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
    selector: sel,
    url: location.href,
    ts: Date.now(),
  });
}, true);

document.addEventListener("keyup", (e) => {
  // Only mirror 'keyup' for shortcuts; ignore if it was plain typing in text fields
  if (isTextLike(e.target) && !isShortcutKey(e)) return;
  const sel = window.__buildSelector(e.target);
  window.__recordStep({
    type: "key",
    kind: "up",
    key: e.key,
    code: e.code,
    ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
    selector: sel,
    url: location.href,
    ts: Date.now(),
  });
}, true);


  // ---------- DRAG & DROP (basic) ----------
  document.addEventListener("dragstart", (e) => {
    const selector = window.__buildSelector(e.target);
    record({ type: "dragstart", selector, url: location.href, ts: now() });
  }, true);
  document.addEventListener("drop", (e) => {
    const selector = window.__buildSelector(e.target);
    record({ type: "drop", selector, url: location.href, ts: now() });
  }, true);
    });


    console.log("✅ Recording started at:", TEST_URL);
    res.json({ ok: true, url: TEST_URL });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e) });
  }
});


/** Stop: close browser and save steps */
app.post("/stop", async (req, res) => {
  try {
    if (!browser) return res.json({ ok: true, saved: 0, note: "No active session" });
    await saveSteps();
    await browser.close();
    browser = null;
    page = null;
    console.log(`📝 Saved ${steps.length} step(s) to ${STEPS_FILE}`);
    return res.json({ ok: true, saved: steps.length, file: STEPS_FILE });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: String(e) });
  }
});

/** Replay: open a new browser and play steps */
// put this near the top of your file
// helpers at top of file
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.post("/replay", async (req, res) => {
  try {
    const data = await fs.readFile(STEPS_FILE, "utf-8");
    const recorded = JSON.parse(data);
    if (!Array.isArray(recorded) || recorded.length === 0) {
      return res.status(400).json({ error: "No steps to replay. Record first." });
    }

    // Tune these to taste (or read from env/query)
    const stepDelay = 150;   // ms between steps
    const typeDelay = 20;    // ms between keystrokes
    const slowMo = 100;      // Puppeteer built-in slow motion per CDP op

    const rb = await puppeteer.launch({
      headless: false,
      slowMo, // <-- slows each action
      defaultViewport: { width: 1280, height: 800 },
      args: ["--window-size=1280,800"],
    });
    const rp = await rb.newPage();

    await rp.goto(startedUrl, { waitUntil: "domcontentloaded" });

    await startScreencastFor(rp);
    // Small helper: scroll + highlight target for 600ms
    async function spotlight(selector) {
      if (!selector) return;
      const el = await rp.$(selector);
      if (!el) return;
      await el.evaluate((node) => {
        node.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      });
      await rp.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const overlay = document.createElement("div");
        overlay.id = "__replayOverlay__";
        overlay.style.position = "fixed";
        overlay.style.left = rect.left + "px";
        overlay.style.top = rect.top + "px";
        overlay.style.width = rect.width + "px";
        overlay.style.height = rect.height + "px";
        overlay.style.border = "2px solid #00e5ff";
        overlay.style.borderRadius = "6px";
        overlay.style.boxShadow = "0 0 10px rgba(0,229,255,0.7)";
        overlay.style.pointerEvents = "none";
        overlay.style.zIndex = "2147483647";
        document.body.appendChild(overlay);
        setTimeout(() => overlay.remove(), 600);
      }, selector);
    }

    for (const step of recorded) {
      console.log("▶️  Replaying:", step);

      if (step.type === "fill") {
        if (!step.selector) continue;
        const el = await rp.waitForSelector(step.selector, { visible: true, timeout: 8000 });
        await spotlight(step.selector);
        // clear and type (skip masked secure values)
        const value = step.secure ? "" : (step.value ?? "");
        // triple-click to select all if possible
        await el.click({ clickCount: 3 }).catch(()=>{});
        await el.focus().catch(()=>{});
        // Clear (in case triple-click didn’t)
        await rp.keyboard.down("Control").catch(()=>{});
        await rp.keyboard.press("KeyA").catch(()=>{});
        await rp.keyboard.up("Control").catch(()=>{});
        await rp.keyboard.press("Backspace").catch(()=>{});
        if (value) await rp.keyboard.type(value, { delay: typeDelay });
      }

      else if (step.type === "click") {
        if (!step.selector) continue;
        await rp.waitForSelector(step.selector, { visible: true, timeout: 8000 });
        await spotlight(step.selector);
        await rp.click(step.selector);
      }

      else if (step.type === "submit") {
        if (step.selector) {
          await rp.waitForSelector(step.selector, { visible: true, timeout: 8000 });
          await spotlight(step.selector);
          const [maybeNav] = await Promise.all([
            rp.waitForNavigation({ waitUntil: "load", timeout: 10000 }).catch(() => null),
            rp.click(step.selector).catch(() => null),
          ]);
        } else {
          // fallback: Enter key if we didn’t capture the button
          await rp.keyboard.press("Enter").catch(()=>{});
          await rp.waitForNavigation({ waitUntil: "load", timeout: 10000 }).catch(()=>null);
        }
      }
      else if (step.type === "select") {
  const el = await rp.waitForSelector(step.selector, { visible: true, timeout: 8000 });
  if (el && Array.isArray(step.values)) await el.select(...step.values);
}

else if (step.type === "check" || step.type === "uncheck") {
  const el = await rp.waitForSelector(step.selector, { visible: true, timeout: 8000 });
  if (el) {
    const cur = await rp.$eval(step.selector, n => !!n.checked).catch(() => null);
    const want = step.type === "check";
    if (cur !== want) await el.click();
  }
}

else if (step.type === "scroll") {
  if (step.target === "window") {
    await rp.evaluate(({x,y}) => window.scrollTo(x||0, y||0), { x: step.x, y: step.y });
  } else if (step.selector) {
    await rp.evaluate((sel, xy) => {
      const el = document.querySelector(sel);
      if (!el) return;
      if (typeof xy.x === "number") el.scrollLeft = xy.x;
      if (typeof xy.y === "number") el.scrollTop  = xy.y;
    }, step.selector, { x: step.x, y: step.y });
  }
}

else if (step.type === "key") {
  const kind = step.kind === "down" ? "down" : "up";
  try { await rp.keyboard[kind](step.key); } catch {}
}

else if (step.type === "navigate") {
  try { await rp.goto(step.url, { waitUntil: "load" }); } catch {}
}

      await sleep(stepDelay); // <-- pause between steps so you can watch it
    }

    await sleep(1200);
    await rb.close();
    res.json({ ok: true, replayed: recorded.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e) });
  }
});



