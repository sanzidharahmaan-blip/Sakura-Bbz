// Global image download cache + retry layer (bot core, no command edits).
// Canvas commands download template images (e.g. i.ibb.co) on every run;
// through a slow proxy that times out intermittently. This patches the
// shared axios instance once at startup: cacheable image GETs are served
// from disk after the first successful download, misses retry with a long
// timeout, and all template URLs found in command files are pre-warmed in
// the background at boot so the first user command never waits on network.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CACHE_DIR = path.join(__dirname, "..", "cache", "image-cache");
const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 60000;

// Hosts/patterns whose images are static templates: safe to cache forever.
// Signed/expiring URLs (fbcdn, graph.facebook.com avatars) are excluded.
const CACHEABLE_HOST = /(^|\.)(ibb\.co|imgur\.com|catbox\.moe|telegra\.ph|wikimedia\.org|unsplash\.com|githubusercontent\.com|jsdelivr\.net)$/i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp)(\?|#|$)/i;
const EXCLUDE_HOST = /(^|\.)(fbcdn\.net|facebook\.com|fbsbx\.com)$/i;

function isCacheable(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    if (EXCLUDE_HOST.test(u.hostname)) return false;
    return CACHEABLE_HOST.test(u.hostname) || IMAGE_EXT.test(u.pathname);
  } catch {
    return false;
  }
}

function cacheFile(url) {
  const hash = crypto.createHash("sha256").update(url).digest("hex");
  const ext = (new URL(url).pathname.match(/\.(jpe?g|png|gif|webp|bmp)$/i) || [".img"])[0];
  return path.join(CACHE_DIR, hash + ext);
}

function readCache(url) {
  try {
    const file = cacheFile(url);
    const buf = fs.readFileSync(file);
    return buf.length > 512 ? buf : null;
  } catch {
    return null;
  }
}

function writeCache(url, buf) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const file = cacheFile(url);
    fs.writeFileSync(file + ".tmp", buf);
    fs.renameSync(file + ".tmp", file);
  } catch { /* cache is best-effort */ }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// In-flight dedupe: many commands asking for the same template at once
// share one download instead of stampeding the slow proxy.
const inflight = new Map();

function install(axios, log) {
  if (axios.__imageCacheInstalled) return;
  axios.__imageCacheInstalled = true;
  const origGet = axios.get.bind(axios);

  async function fetchWithRetry(url, config) {
    let lastErr;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await origGet(url, {
          ...config,
          responseType: "arraybuffer",
          timeout: Math.max(config?.timeout || 0, TIMEOUT_MS)
        });
        const buf = Buffer.from(res.data);
        if (buf.length <= 512) throw new Error("image too small: " + buf.length);
        writeCache(url, buf);
        return { ...res, data: buf };
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_ATTEMPTS) await sleep(1500 * attempt);
      }
    }
    const stale = readCache(url);
    if (stale) return { data: stale, status: 200, headers: {}, config, fromCache: true };
    throw lastErr;
  }

  axios.get = function (url, config = {}) {
    if (typeof url !== "string" || !isCacheable(url) || config.responseType === "stream")
      return origGet(url, config);
    const cached = readCache(url);
    if (cached)
      return Promise.resolve({ data: cached, status: 200, headers: {}, config, fromCache: true });
    if (!inflight.has(url))
      inflight.set(url, fetchWithRetry(url, config).finally(() => inflight.delete(url)));
    return inflight.get(url);
  };

  // Pre-warm: scan command files for cacheable image URLs and download
  // them in the background (retrying) so templates are on disk before
  // anyone runs a command. Never blocks boot, never throws.
  async function prewarm() {
    const urls = new Set();
    try {
      const dir = path.join(__dirname, "..", "scripts", "cmds");
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".js")) continue;
        const src = fs.readFileSync(path.join(dir, name), "utf8");
        for (const m of src.matchAll(/https?:\/\/[^\s"'`\\]+/g)) {
          const url = m[0].replace(/[),.;]+$/, "");
          if (isCacheable(url) && !url.includes("${")) urls.add(url);
        }
      }
    } catch { return; }
    const missing = [...urls].filter(u => !readCache(u));
    if (!missing.length) {
      log?.info?.("IMAGE CACHE", `Pre-warm: all ${urls.size} template images already cached`);
      return;
    }
    log?.info?.("IMAGE CACHE", `Pre-warming ${missing.length}/${urls.size} template images...`);
    let ok = 0;
    const queue = [...missing];
    async function worker() {
      while (queue.length) {
        const url = queue.shift();
        try { await axios.get(url, { responseType: "arraybuffer" }); ok++; }
        catch { /* fetchWithRetry already retried; next boot tries again */ }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    log?.info?.("IMAGE CACHE", `Pre-warm done: ${ok}/${missing.length} downloaded, rest will retry on demand`);
  }

  setTimeout(() => prewarm().catch(() => {}), 3000).unref?.();
}

module.exports = { install, isCacheable, cacheFile, readCache, writeCache, CACHE_DIR };
