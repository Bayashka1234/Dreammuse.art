import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = process.cwd();
const pageUrl = process.argv[2] || "http://127.0.0.1:4175/memory-engine.html";
const outputPath = path.resolve(process.argv[3] || path.join(root, "public", "memory-engine-teaser.mp4"));
const audioPath = path.join(root, "public", "lex-aeterna.mp3");
const browserPath = process.env.EDGE_PATH || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
const fps = 24;
const sleep = (ms) => delay(Math.max(0, ms));

await access(browserPath);
await access(audioPath);
await mkdir(path.dirname(outputPath), { recursive: true });

const portProbe = createServer();
await new Promise((resolve, reject) => {
  portProbe.once("error", reject);
  portProbe.listen(0, "127.0.0.1", resolve);
});
const debugPort = portProbe.address().port;
await new Promise((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));

const tempDir = await mkdtemp(path.join(tmpdir(), "memory-engine-teaser-"));
const frameDir = path.join(tempDir, "frames");
await mkdir(frameDir);

let browser;
let socket;
let browserWebSocketUrl;
let capture = false;
let frameCount = 0;
let frameWriteChain = Promise.resolve();
let frameError;
let shuttingDown = false;
const pending = new Map();
let commandId = 0;

function command(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++commandId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

function evaluate(expression) {
  return command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
}

async function click(selector) {
  const response = await evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error("Missing element: " + ${JSON.stringify(selector)});
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const location = response.result.result.value;
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: location.x, y: location.y });
  await command("Input.dispatchMouseEvent", { type: "mousePressed", x: location.x, y: location.y, button: "left", buttons: 1, clickCount: 1 });
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", x: location.x, y: location.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(350);
}

async function setCaption(text) {
  await evaluate(`(() => {
    const caption = document.getElementById("promo-caption");
    caption.classList.remove("final");
    caption.textContent = ${JSON.stringify(text)};
    caption.style.opacity = "1";
  })()`);
}

async function drawTrace(points, durationMs) {
  const steps = 72;
  const [p0, p1, p2, p3] = points;
  const pointAt = (t) => {
    const u = 1 - t;
    return {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y
    };
  };
  const start = pointAt(0);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
  await command("Input.dispatchMouseEvent", { type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1 });
  const startedAt = performance.now();
  for (let i = 1; i <= steps; i++) {
    const point = pointAt(i / steps);
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "left", buttons: 1 });
    await sleep(startedAt + durationMs * i / steps - performance.now());
  }
  const end = pointAt(1);
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1 });
}

async function waitForDevTools(url) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (browser.exitCode !== null) throw new Error(`Edge exited before DevTools was ready (${browser.exitCode})`);
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {}
    await sleep(250);
  }
  throw new Error("Timed out waiting for Edge DevTools");
}

async function closeRemoteBrowser() {
  if (!browserWebSocketUrl) return;
  const control = new WebSocket(browserWebSocketUrl);
  await new Promise((resolve, reject) => {
    control.addEventListener("open", resolve, { once: true });
    control.addEventListener("error", () => reject(new Error("Could not close the capture browser")), { once: true });
  });
  const closed = new Promise((resolve) => control.addEventListener("close", resolve, { once: true }));
  control.send(JSON.stringify({ id: 1, method: "Browser.close" }));
  await Promise.race([closed, sleep(3000)]);
  if (control.readyState === WebSocket.OPEN) control.close();
}

try {
  browser = spawn(browserPath, [
    "--headless=new",
    "--enable-gpu-rasterization",
    "--disable-extensions",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-allow-origins=*",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${path.join(tempDir, "profile")}`,
    "--window-size=1920,1080",
    "--force-device-scale-factor=1",
    pageUrl
  ], { stdio: "ignore" });

  const versionResponse = await waitForDevTools(`http://127.0.0.1:${debugPort}/json/version`);
  browserWebSocketUrl = (await versionResponse.json()).webSocketDebuggerUrl;
  const targetsResponse = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = await targetsResponse.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("memory-engine.html"));
  if (!target) throw new Error("The Memory Engine page target was not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not connect to Edge DevTools")), { once: true });
  });
  socket.addEventListener("message", async (event) => {
    const raw = typeof event.data === "string" ? event.data : await event.data.text();
    const message = JSON.parse(raw);
    if (message.method === "Page.screencastFrame") {
      if (capture) {
        const index = frameCount++;
        const filename = path.join(frameDir, `frame_${String(index).padStart(6, "0")}.jpg`);
        frameWriteChain = frameWriteChain
          .then(() => writeFile(filename, Buffer.from(message.params.data, "base64")))
          .catch((error) => { frameError = error; capture = false; });
      }
      command("Page.screencastFrameAck", { sessionId: message.params.sessionId })
        .catch((error) => { frameError = error; capture = false; });
      return;
    }
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message);
    }
  });
  socket.addEventListener("close", () => {
    if (shuttingDown) {
      pending.clear();
      return;
    }
    for (const request of pending.values()) request.reject(new Error("Edge DevTools connection closed"));
    pending.clear();
  });

  await command("Page.enable");
  await command("Runtime.enable");
  await command("Page.setDeviceMetricsOverride", {
    width: 1920,
    height: 1080,
    deviceScaleFactor: 1,
    mobile: false
  });
  await command("Page.navigate", { url: pageUrl });
  await sleep(2500);
  await evaluate(`(() => {
    const style = document.createElement("style");
    style.textContent = "#promo-caption{position:fixed;z-index:10;top:20%;left:10%;width:80%;color:#e7cd91;text-align:center;font:500 19px/1.6 Arial,sans-serif;letter-spacing:.24em;text-shadow:0 2px 24px #000;white-space:pre-line;opacity:0;transition:opacity .5s;pointer-events:none}#promo-caption.final{inset:0;top:0;left:0;width:100%;display:grid;align-content:center;justify-items:center;background:radial-gradient(ellipse at center,rgba(8,15,22,.86),rgba(3,5,10,.91));font:400 18px/1.8 Georgia,serif;letter-spacing:.2em}#promo-caption.final strong{display:block;margin:20px 0;color:#a0e9d8;font:400 clamp(50px,8vw,100px)/1 Georgia,serif;letter-spacing:.02em}#promo-caption.final em{color:#e7cd91;font-size:12px;font-style:normal;letter-spacing:.32em}";
    document.head.append(style);
    const caption = document.createElement("div");
    caption.id = "promo-caption";
    document.body.append(caption);
  })()`);

  capture = true;
  const startRecording = performance.now();
  await command("Page.startScreencast", {
    format: "jpeg",
    quality: 92,
    maxWidth: 1920,
    maxHeight: 1080,
    everyNthFrame: 1
  });
  await sleep(3200);
  await click("#begin");
  await sleep(3100);
  await click("#enter-sky");
  await sleep(1400);
  await click("#sound");

  await setCaption("DRAW A TRACE");
  await drawTrace([{ x: 180, y: 720 }, { x: 520, y: 300 }, { x: 1220, y: 820 }, { x: 1730, y: 390 }], 3000);
  await setCaption("A GESTURE BECOMES A CONSTELLATION");
  await sleep(3600);

  await setCaption("THE SKY REMEMBERS");
  await drawTrace([{ x: 300, y: 330 }, { x: 700, y: 680 }, { x: 1220, y: 250 }, { x: 1630, y: 690 }], 3000);
  await sleep(3200);

  await setCaption("387  →  1052  →  Ω  →  ∞");
  await drawTrace([{ x: 280, y: 570 }, { x: 680, y: 160 }, { x: 1250, y: 900 }, { x: 1660, y: 450 }], 3000);
  await sleep(700);
  await evaluate(`(() => {
    const caption = document.getElementById("promo-caption");
    caption.classList.add("final");
    caption.innerHTML = "DREAM THE MUSE<strong>THE MEMORY ENGINE</strong><em>A GESTURE BECOMES A UNIVERSE</em><br>387 → 1052 → Ω → ∞";
  })()`);
  await sleep(5000);
  await command("Page.stopScreencast");
  capture = false;
  await frameWriteChain;
  shuttingDown = true;
  await closeRemoteBrowser();

  const duration = (performance.now() - startRecording) / 1000;
  if (frameError) throw frameError;
  if (frameCount < 24 || duration <= 0) throw new Error(`Capture was too short (${frameCount} frames)`);
  const inputRate = (frameCount / duration).toFixed(6);
  const fadeStart = Math.max(0, duration - 2.4).toFixed(2);
  const ffmpeg = spawn(ffmpegPath, [
    "-y", "-hide_banner", "-loglevel", "error",
    "-framerate", inputRate,
    "-i", path.join(frameDir, "frame_%06d.jpg"),
    "-i", audioPath,
    "-t", duration.toFixed(2),
    "-vf", "scale=1920:1080:flags=lanczos,format=yuv420p",
    "-af", `loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeStart}:d=2.4`,
    "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-r", String(fps),
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
    "-shortest", "-movflags", "+faststart",
    "-metadata", "title=The Memory Engine - teaser",
    outputPath
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let stderr = "";
  ffmpeg.stderr.setEncoding("utf8");
  ffmpeg.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-6000); });
  await new Promise((resolve, reject) => {
    ffmpeg.once("error", reject);
    ffmpeg.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`FFmpeg failed (${code}): ${stderr}`)));
  });
  console.log(`Created ${outputPath} (${frameCount} frames, ${duration.toFixed(1)} seconds at ${fps} fps)`);
} finally {
  capture = false;
  if (socket && socket.readyState === WebSocket.OPEN) socket.close();
  if (browser && browser.exitCode === null) {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    browser.kill();
    await Promise.race([exited, sleep(2000)]);
  }
  await sleep(500);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(tempDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (!["EBUSY", "EPERM"].includes(error.code) || attempt === 4) throw error;
      await sleep(500);
    }
  }
}
