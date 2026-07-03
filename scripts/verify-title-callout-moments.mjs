// scripts/verify-title-callout-moments.mjs
// Drives the shipped app in headless Chrome and proves the creator-facing timed
// TITLE and CALLOUT text moments end to end, matching issue #169's verification
// contract: upload two generated speaker WebM videos through the normal Host and
// Guest controls, add a Title moment from 1s-3s and a Callout moment from 4s-6s
// through the real moments UI, EDIT the title's text in place (the "editable
// text" capability), then play/scrub the preview and confirm — by sampling the
// canvas pixels where each banner renders — that the title is visible around 2s
// and gone after 3s, and the callout is visible around 5s and gone after 6s
// (neither in the gap). It confirms the moments coexist with an imported caption
// and survive a preset switch with export still enabled, then clicks the real
// Export action, loads the produced file back into a <video>, and samples decoded
// frames at ~2s / ~5s / ~7s to prove the title appears only in the first window,
// the callout only in the second, the speaker pixels still render, and the file
// carries audible (non-silent) audio. All pixel assertions are region-based and
// tolerant of encoder loss; every wait polls a natural condition — no committed
// fixtures, seeded media, or verifier-only product paths. Mirrors the CDP harness
// used by the other rendered checks.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findChrome() {
  const candidates = [process.env.CHROME_BIN, "google-chrome", "chromium", "chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
  for (const c of candidates) if (spawnSync(c, ["--version"], { encoding: "utf8" }).status === 0) return c;
  throw new Error("Chrome/Chromium was not found. Set CHROME_BIN to run title/callout verification.");
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (done) return; done = true; clearTimeout(t); child.off("exit", onExit); resolve(ok); };
    const onExit = () => finish(true);
    const t = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}
async function stopChrome(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, 2000)) return;
  child.kill("SIGKILL");
  await waitForExit(child, 2000);
}
async function removeDirEventually(dir) {
  for (let i = 0; i < 8; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; }
    catch (e) { if (i === 7) return; await sleep(100 * (i + 1)); }
  }
}
async function fetchJson(url, attempts = 60) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); last = new Error("HTTP " + r.status); }
    catch (e) { last = e; }
    await sleep(250);
  }
  throw last;
}
function connectWebSocket(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  ws.addEventListener("message", (event) => {
    const m = JSON.parse(event.data);
    if (!m.id || !pending.has(m.id)) return;
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const send = (method, params = {}) => {
    const callId = ++id;
    ws.send(JSON.stringify({ id: callId, method, params }));
    return new Promise((resolve, reject) => pending.set(callId, { resolve, reject }));
  };
  return { ws, ready, send };
}

const browserExpression = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const assert = (c, m) => { if (!c) throw new Error(m); };
  const waitFor = async (fn, label, tries) => {
    for (let i = 0; i < (tries || 200); i++) { if (fn()) return; await sleep(50); }
    throw new Error(label);
  };

  // ~8.2s solid-color speaker video (uniform frames — no baked-in text — so the
  // moment-banner regions are trivially distinguishable) with an audio tone, so
  // the exported file also carries decodable, non-silent audio.
  async function makeVideo(name, color, freq) {
    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext("2d");
    const stream = canvas.captureStream(12);
    const ac = new AudioContext();
    const osc = ac.createOscillator(); osc.frequency.value = freq || 440;
    const d = ac.createMediaStreamDestination(); osc.connect(d); osc.start();
    const mix = new MediaStream([...stream.getVideoTracks(), ...d.stream.getAudioTracks()]);
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus") ? "video/webm;codecs=vp8,opus" : "video/webm";
    const rec = new MediaRecorder(mix, { mimeType });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.start(250);
    for (let i = 0; i < 82; i++) { ctx.fillStyle = color; ctx.fillRect(0, 0, 320, 180); await sleep(100); }
    await new Promise((r) => { rec.onstop = r; rec.stop(); });
    osc.stop(); ac.close(); stream.getTracks().forEach((t) => t.stop());
    return new File(chunks, name, { type: "video/webm" });
  }
  const uploadTo = (input, file) => { const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files; input.dispatchEvent(new Event("change", { bubbles: true })); };
  const typeInto = (input, v) => { input.value = v; input.dispatchEvent(new Event("input", { bubbles: true })); };

  // The title bar renders across the top of the stage; the callout as a
  // left-anchored lower-third banner. "Present" = mostly dark backing pixels
  // plus some light text; "absent" = plain bright video (the generated speakers
  // are solid red/green, so the regions carry no dark/white pixels when no moment
  // is drawn). Bounds are inset from the drawn bars so the checks stay tolerant
  // of encoder loss and rounding. These match the shipped title/callout render.
  const TITLE_REGION = { x0: 10, y0: 7, x1: 90, y1: 17 };
  const CALLOUT_REGION = { x0: 7, y0: 78, x1: 32, y1: 85 };
  function regionStats(canvas, region) {
    const w = canvas.width, h = canvas.height;
    const x0 = Math.floor(region.x0 / 100 * w), x1 = Math.floor(region.x1 / 100 * w);
    const y0 = Math.floor(region.y0 / 100 * h), y1 = Math.floor(region.y1 / 100 * h);
    const data = canvas.getContext("2d").getImageData(x0, y0, x1 - x0, y1 - y0).data;
    let dark = 0, light = 0, bright = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r < 70 && g < 70 && b < 70) dark++;
      if (r > 180 && g > 180 && b > 180) light++;
      if (r > 110 || g > 110 || b > 110) bright++;
    }
    return { dark: dark / n, light: light / n, bright: bright / n };
  }
  const stage = () => document.querySelector("#stage-canvas");
  const titleShown = () => { const s = regionStats(stage(), TITLE_REGION); return s.dark > 0.45 && s.light > 0.004; };
  const calloutShown = () => { const s = regionStats(stage(), CALLOUT_REGION); return s.dark > 0.45 && s.light > 0.004; };
  const titleAbsent = () => { const s = regionStats(stage(), TITLE_REGION); return s.dark < 0.1 && s.light < 0.01; };
  const calloutAbsent = () => { const s = regionStats(stage(), CALLOUT_REGION); return s.dark < 0.1 && s.light < 0.01; };

  await waitFor(() => window.PDC && window.PDC.moments && window.PDC.moments.updateMoment
    && document.querySelector('[data-file-bucket="host"]') && document.querySelector("#moment-add")
    && document.querySelector("#export") && document.querySelector("#scrub"),
    "shipped moment/edit/scrub/export controls should exist");

  // Model semantics: title 1-3s and callout 4-6s activate [start, end); an
  // in-place edit reschedules a moment without adding a new one.
  {
    const scratch = window.PDC.episode.createEpisode({});
    const t = window.PDC.moments.addMoment(scratch, { type: "title", text: "T", start: "0:01", end: "0:03" });
    window.PDC.moments.addMoment(scratch, { type: "callout", text: "C", start: "0:04", end: "0:06" });
    const at = (x) => window.PDC.moments.activeMoments(scratch, x).map((m) => m.type).join(",");
    assert(at(0) === "" && at(1) === "title" && at(2.9) === "title", "title active only inside 1-3s");
    assert(at(3) === "" && at(3.5) === "", "gap between title and callout shows nothing");
    assert(at(4) === "callout" && at(5.9) === "callout" && at(6) === "", "callout active only inside 4-6s");
    window.PDC.moments.updateMoment(scratch, t.id, { text: "T2", start: "0:02", end: "0:05" });
    assert(window.PDC.moments.listMoments(scratch).length === 2, "editing must not add a moment");
    assert(at(4) === "title,callout", "edited title is rescheduled into 2-5s");
  }

  // Upload two speaker videos through the normal Host and Guest controls.
  const [host, guest] = await Promise.all([
    makeVideo("host.webm", "#b91c1c", 300),
    makeVideo("guest.webm", "#10b981", 520),
  ]);
  uploadTo(document.querySelector('[data-file-bucket="host"]'), host);
  await sleep(100);
  uploadTo(document.querySelector('[data-file-bucket="guest1"]'), guest);
  await waitFor(() => document.querySelectorAll("video[data-speaker]").length === 2, "two decoder videos should exist");
  const vids = [...document.querySelectorAll("video[data-speaker]")];
  await waitFor(
    () => vids.every((v) => v.readyState >= 2 && isFinite(v.duration) && v.duration >= 7.2),
    "uploaded speakers should decode with a real duration covering both moment windows", 400,
  );

  typeInto(document.querySelector('[data-link-bucket="host"]'), "https://x.com/hostperson");
  typeInto(document.querySelector('[data-link-bucket="guest1"]'), "https://x.com/guestperson");

  // Choose Split.
  document.querySelector('[data-preset="split"]').click();
  await waitFor(() => stage().dataset.preset === "split", "Split preset should be active");

  // Add a Title moment (1s-3s) and a Callout moment (4s-6s) through the real UI.
  function addMomentViaUi(type, text, start, end) {
    const sel = document.querySelector("#moment-type");
    sel.value = type; sel.dispatchEvent(new Event("change", { bubbles: true }));
    typeInto(document.querySelector("#moment-text"), text);
    typeInto(document.querySelector("#moment-start"), start);
    typeInto(document.querySelector("#moment-end"), end);
    document.querySelector("#moment-add").click();
  }
  addMomentViaUi("title", "SEGMENT ONE OPENER", "0:01", "0:03");
  await waitFor(() => document.querySelectorAll("#moment-list li").length === 1, "title moment should appear in the list");
  addMomentViaUi("callout", "GUEST NAME REFERENCE", "0:04", "0:06");
  await waitFor(() => document.querySelectorAll("#moment-list li").length === 2, "callout moment should appear in the list");
  let listText = document.querySelector("#moment-list").textContent;
  assert(listText.includes("SEGMENT ONE OPENER") && listText.includes("0:01") && listText.includes("0:03"), "list should show the title moment with its 1-3s range");
  assert(listText.includes("GUEST NAME REFERENCE") && listText.includes("0:04") && listText.includes("0:06"), "list should show the callout moment with its 4-6s range");

  // EDITABLE TEXT: reopen the title moment and reword it in place through the
  // real Edit → Save controls, then confirm the list shows the new text (and not
  // the old) while its 1-3s window is unchanged.
  const titleLi = [...document.querySelectorAll("#moment-list li")].find((li) => li.dataset.momentType === "title");
  assert(titleLi, "the title moment row should be present");
  titleLi.querySelector(".moment-edit").click();
  await waitFor(() => {
    const row = [...document.querySelectorAll("#moment-list li")].find((li) => li.dataset.momentType === "title");
    return row && row.querySelector(".moment-edit-text");
  }, "clicking Edit should reveal an editable text field for the title");
  const editRow = [...document.querySelectorAll("#moment-list li")].find((li) => li.dataset.momentType === "title");
  typeInto(editRow.querySelector(".moment-edit-text"), "REVISED SEGMENT TITLE");
  editRow.querySelector(".moment-save").click();
  await waitFor(() => {
    const txt = document.querySelector("#moment-list").textContent;
    return txt.includes("REVISED SEGMENT TITLE") && !txt.includes("SEGMENT ONE OPENER");
  }, "saving the edit should replace the title's text in place");
  listText = document.querySelector("#moment-list").textContent;
  assert(listText.includes("0:01") && listText.includes("0:03"), "the edited title keeps its 1-3s window");
  assert(document.querySelectorAll("#moment-list li").length === 2, "editing must not add or drop moments");

  // PLAYBACK: restart from 0 and watch the live schedule advance — the title
  // appears inside 1-3s and then clears. (The precise, per-window checks for both
  // the title and callout are done deterministically via the scrub control below,
  // which seeks every speaker to the exact time; free-running playback of two
  // independently-looping videos makes the composed timeline jitter, so it is not
  // a reliable clock for sampling a narrow window.)
  document.querySelector("#restart").click();
  await waitFor(() => titleShown() && calloutAbsent(), "title should appear during live playback inside 1-3s (Split)", 160);
  await waitFor(() => titleAbsent(), "title should disappear during live playback once it passes 0:03", 220);

  // SCRUB: pause, then sample exact times through the real scrub control.
  function pausePreview() {
    const btn = document.querySelector("#play");
    if (btn.textContent.indexOf("Pause") !== -1) btn.click();
  }
  const scrub = document.querySelector("#scrub");
  async function scrubTo(t) {
    await waitFor(() => !scrub.disabled && Number(scrub.max) >= 6.5, "scrub bar should span the episode", 120);
    scrub.value = String(t);
    scrub.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(80);
  }
  pausePreview();
  await scrubTo(2);
  await waitFor(() => titleShown() && calloutAbsent(), "scrubbed to 2s: title shown, callout absent (Split)");
  const titleAt2 = regionStats(stage(), TITLE_REGION);
  await scrubTo(3.5);
  await waitFor(() => titleAbsent() && calloutAbsent(), "scrubbed to 3.5s: neither moment shown (gap)");
  assert(regionStats(stage(), TITLE_REGION).bright > 0.5, "at 3.5s the title region should show plain bright video");
  await scrubTo(5);
  await waitFor(() => calloutShown() && titleAbsent(), "scrubbed to 5s: callout shown, title absent (Split)");
  const calloutAt5 = regionStats(stage(), CALLOUT_REGION);
  await scrubTo(6.5);
  await waitFor(() => calloutAbsent() && titleAbsent(), "scrubbed to 6.5s: callout gone after 0:06");

  // COEXISTENCE: importing a caption must not remove the title/callout, and
  // export must stay available. Paste a one-cue transcript through the real UI.
  typeInto(document.querySelector("#caption-text"), "WEBVTT\\n\\n00:00:00.000 --> 00:00:02.000\\nLIVE CAPTION LINE");
  document.querySelector("#caption-load").click();
  await waitFor(() => document.querySelectorAll("#moment-list li").length === 3, "imported caption should add a third moment alongside title and callout");
  listText = document.querySelector("#moment-list").textContent;
  assert(listText.includes("REVISED SEGMENT TITLE") && listText.includes("GUEST NAME REFERENCE") && listText.includes("LIVE CAPTION LINE"),
    "title, callout, and caption moments should coexist in the list");
  assert(!document.querySelector("#export").disabled, "export should stay available after importing a caption");

  // PRESET SWITCH must leave export available and keep the moments attached.
  document.querySelector('[data-preset="stack"]').click();
  await waitFor(() => stage().dataset.preset === "stack", "Stack preset should apply");
  assert(document.querySelectorAll("#moment-list li").length === 3, "moments should survive switching to Stack");
  assert(!document.querySelector("#export").disabled, "export should stay available after a preset switch");
  document.querySelector('[data-preset="split"]').click();
  await waitFor(() => stage().dataset.preset === "split", "Split should be re-applied before export");

  // EXPORT: click the real Export action and read the product's own download.
  await waitFor(() => !document.querySelector("#export").disabled, "Export should be enabled");
  document.querySelector("#export").click();
  await waitFor(
    () => document.querySelector("#export-download") && document.querySelector("#export-playback"),
    "export should produce a downloadable result", 760,
  );
  const resultText = document.querySelector("#export-result").textContent || "";
  assert(!/failed/i.test(resultText), "export must not report failure: " + resultText);
  const href = document.querySelector("#export-download").getAttribute("href");
  assert(href && href.indexOf("blob:") === 0, "download link should be a real blob URL");
  const blob = await (await fetch(href)).blob();
  assert(blob.size > 4096, "exported file should carry real bytes, got " + blob.size);

  // Prove the exported file is a genuinely playable video that carries AUDIBLE
  // (non-silent) mixed speaker audio.
  const abuf = await blob.arrayBuffer();
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  let audioPeak = 0, audioSamples = 0;
  try {
    const decoded = await ac.decodeAudioData(abuf.slice(0));
    audioSamples = decoded.length;
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < data.length; i += 97) { const a = Math.abs(data[i]); if (a > audioPeak) audioPeak = a; }
    }
  } catch (e) {
    throw new Error("exported file has no decodable audio track (" + e.name + ")");
  } finally { ac.close(); }
  assert(audioSamples > 0 && audioPeak > 1e-4, "exported audio must be audible (non-silent), peak=" + audioPeak);

  // Load the exported file back into a <video>, resolve its real duration
  // (recorder WebM reports Infinity until nudged), then seek into and outside
  // each window and sample the decoded frames.
  const v = document.createElement("video");
  v.muted = true; v.src = URL.createObjectURL(blob);
  await new Promise((r) => { v.onloadedmetadata = r; v.onerror = r; setTimeout(r, 5000); });
  assert(v.videoWidth > 0 && v.videoHeight > 0, "exported file should be a playable video with real dimensions");
  if (!isFinite(v.duration)) {
    v.currentTime = 1e7;
    await waitFor(() => isFinite(v.duration), "exported duration should resolve", 220);
  }
  assert(v.duration >= 6.9, "export should cover both windows, duration=" + v.duration);

  const probe = document.createElement("canvas");
  probe.width = v.videoWidth; probe.height = v.videoHeight;
  async function seekAndSample(t) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (done) return; done = true; v.removeEventListener("seeked", fin); resolve(); };
      v.addEventListener("seeked", fin);
      setTimeout(fin, 4000);
      try { v.currentTime = t; } catch (e) { fin(); }
    });
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (done) return; done = true; resolve(); };
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(fin);
      setTimeout(fin, 350);
    });
    probe.getContext("2d").drawImage(v, 0, 0, probe.width, probe.height);
    return {
      t,
      title: regionStats(probe, TITLE_REGION),
      callout: regionStats(probe, CALLOUT_REGION),
      frame: regionStats(probe, { x0: 0, y0: 0, x1: 100, y1: 100 }),
    };
  }
  const afterT = Math.min(7, v.duration - 0.25);
  const inTitle = await seekAndSample(2);
  const inCallout = await seekAndSample(5);
  const afterBoth = await seekAndSample(afterT);
  const burnedIn = (s) => s.dark > 0.3 && s.light > 0.0015;
  const plain = (s) => s.dark < 0.15;
  // ~2s: title only, speakers still rendering.
  assert(inTitle.frame.bright > 0.2, "exported frame at 2s should be nonblank (speaker pixels render)");
  assert(burnedIn(inTitle.title), "title should be burned into the exported frame at 2s: " + JSON.stringify(inTitle.title));
  assert(plain(inTitle.callout), "no callout should be burned in at 2s: " + JSON.stringify(inTitle.callout));
  // ~5s: callout only, speakers still rendering.
  assert(inCallout.frame.bright > 0.2, "exported frame at 5s should be nonblank (speaker pixels render)");
  assert(burnedIn(inCallout.callout), "callout should be burned into the exported frame at 5s: " + JSON.stringify(inCallout.callout));
  assert(plain(inCallout.title), "no title should be burned in at 5s: " + JSON.stringify(inCallout.title));
  // ~7s: neither, speakers still rendering.
  assert(afterBoth.frame.bright > 0.2, "exported frame at ~7s should be nonblank (speaker pixels render)");
  assert(plain(afterBoth.title) && plain(afterBoth.callout), "neither title nor callout should be burned in at ~7s: " + JSON.stringify({ title: afterBoth.title, callout: afterBoth.callout }));

  return {
    momentsListed: document.querySelectorAll("#moment-list li").length,
    editedTitleInList: /REVISED SEGMENT TITLE/.test(document.querySelector("#moment-list").textContent),
    preview: { titleAt2, calloutAt5 },
    exportBytes: blob.size,
    exportDuration: Number(v.duration.toFixed(2)),
    audio: { samples: audioSamples, peak: Number(audioPeak.toFixed(4)) },
    exportSamples: { inTitle, inCallout, afterBoth },
  };
})()
`;

async function main() {
  const chrome = findChrome();
  const port = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdc-title-callout-"));
  const entryUrl = pathToFileURL(path.join(root, "index.html")).href;
  const child = spawn(chrome, [
    "--headless=new", "--no-sandbox", "--disable-gpu",
    "--autoplay-policy=no-user-gesture-required", "--allow-file-access-from-files",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, entryUrl,
  ]);
  try {
    const targets = await fetchJson(`http://127.0.0.1:${port}/json`);
    const page = targets.find((t) => t.type === "page");
    if (!page) throw new Error("Chrome did not expose a page target");
    const { ws, ready, send } = connectWebSocket(page.webSocketDebuggerUrl);
    await ready;
    await send("Runtime.enable");
    // 120s budget: two ~8s in-browser media generations, moment add + edit,
    // playback + scrub sampling, caption import, preset switch, one full-length
    // export, audio decode, and three decode-seeks.
    const result = await send("Runtime.evaluate", { expression: browserExpression, awaitPromise: true, returnByValue: true, timeout: 120000 });
    ws.close();
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    console.log("verify-title-callout-moments: OK — timed title (1-3s) and callout (4-6s) render only in-window, are editable in place, coexist with captions, survive a preset switch, and are burned into a playable export carrying audible audio");
    console.log(JSON.stringify(result.result.value, null, 2));
  } finally {
    await stopChrome(child);
    await removeDirEventually(profileDir);
  }
}

main().catch((e) => { console.error(`verify-title-callout-moments: ${e.message}`); process.exit(1); });
