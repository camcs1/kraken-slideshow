#!/usr/bin/env node
/*
 * Local copies of the playlist's pictures and videos, so a dead third-party link
 * doesn't leave a hole in the slideshow. Zero dependencies (Node 18+).
 *
 * The original URL is the identity: a copy is stored as <sha1 of the URL>.<type>,
 * so the playlist saved in CAM never changes. The folder lives outside the repo,
 * which is public and must not carry other people's media. An existing copy is
 * never overwritten by mirroring: the host may since have swapped the file for a
 * "this was removed" picture.
 *
 * By hand:   node media-store.js add <original url> <file>     (replaces a copy)
 *            node media-store.js import <manifest.json>        (a backup folder)
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");

const DIR = process.env.KRAKEN_MEDIA_DIR || path.join(__dirname, "..", "..", "kraken-media");
const MAX_BYTES = 50 * 1024 * 1024;
const RETRY_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 60 * 1000;
const TYPES = { gif: "image/gif", png: "image/png", jpg: "image/jpeg", webp: "image/webp",
                avif: "image/avif", mp4: "video/mp4", webm: "video/webm" };

// By content, not by URL or headers: an error page saved as "x.gif" is no copy.
function sniff(b) {
  const ascii = (from, to) => b.toString("latin1", from, to);
  if (b.length < 12) return null;
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "gif";
  if (ascii(1, 4) === "PNG" && b[0] === 0x89) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(4, 8) === "ftyp") return ascii(8, 12).startsWith("avi") ? "avif" : "mp4";
  if (b.readUInt32BE(0) === 0x1a45dfa3) return "webm";
  return null;
}

const keyOf = url => crypto.createHash("sha1").update(url).digest("hex");
const isWebUrl = url => typeof url === "string" && /^https?:\/\//i.test(url);

function find(url) {
  const key = keyOf(url);
  for (const ext of Object.keys(TYPES)) {
    const file = path.join(DIR, `${key}.${ext}`);
    if (fs.existsSync(file)) return { file, type: TYPES[ext] };
  }
  return null;
}

// Write under a temporary name, then rename: a half-written copy is never served.
function save(url, data) {
  const ext = sniff(data);
  if (!ext) throw new Error("not a picture or video");
  if (data.length > MAX_BYTES) throw new Error("larger than 50 MB");
  fs.mkdirSync(DIR, { recursive: true });
  const name = `${keyOf(url)}.${ext}`;
  const tmp = path.join(DIR, `${name}.part`);
  fs.writeFileSync(tmp, data);
  const old = find(url);
  fs.renameSync(tmp, path.join(DIR, name));
  if (old && path.basename(old.file) !== name) fs.unlinkSync(old.file);
  if (!old) fs.appendFileSync(path.join(DIR, "sources.tsv"), `${name}\t${url}\n`);
  return name;
}

/* ----------------------------------------------------------- mirroring */

// Cameras and other things on the home network are live pictures, not files to keep.
function isPrivateAddress(ip) {
  if (net.isIPv6(ip)) return /^(::1?$|f[cd]|fe[89ab]|::ffff:)/i.test(ip);
  const [a, b] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) ||
         (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
}

async function isPublicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(a => a.address);
  return addresses.length > 0 && !addresses.some(isPrivateAddress);
}

// Returns the file's bytes, or { skip: reason } for something that shouldn't be kept.
async function download(url) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let next = url, res = null;
  for (let hop = 0; hop < 6; hop++) {
    if (!isWebUrl(next) || !(await isPublicHost(new URL(next).hostname))) return { skip: "not a public address" };
    res = await fetch(next, { redirect: "manual", signal, headers: { "user-agent": "Mozilla/5.0 (KrakenBridge)" } });
    const to = res.status >= 300 && res.status < 400 && res.headers.get("location");
    if (!to) break;
    await res.body?.cancel();
    next = new URL(to, next).href;
  }
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  // A feed that changes (webcam, radar) says so; a saved copy would freeze it.
  if (/no-store|no-cache/i.test(res.headers.get("cache-control") || "")) {
    await res.body?.cancel();
    return { skip: "the host marks it as changing" };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error("larger than 50 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function createMediaStore({ log }) {
  const queue = new Set();
  const failed = new Map();   // url -> { at, reason }
  let running = false;
  let served = 0, missed = 0, lastServed = null;   // shows whether the page really gets the copies

  async function drain() {
    if (running) return;
    running = true;
    for (const url of queue) {
      try {
        if (!find(url)) {
          const data = await download(url);
          if (data.skip) failed.set(url, { at: Infinity, reason: data.skip });
          else { save(url, data); failed.delete(url); log(`media: saved ${url}`); }
        }
      } catch (err) {
        failed.set(url, { at: Date.now(), reason: err.message });
        log(`media: could not save ${url}: ${err.message}`);
      }
      queue.delete(url);
    }
    running = false;
  }

  return {
    mirror(urls) {
      for (const url of urls) {
        if (!isWebUrl(url) || find(url)) continue;
        const f = failed.get(url);
        if (f && (f.at === Infinity || Date.now() - f.at < RETRY_MS)) continue;
        queue.add(url);
      }
      drain();
    },

    status() {
      let files = 0;
      try { files = fs.readdirSync(DIR).filter(n => TYPES[path.extname(n).slice(1)]).length; } catch { /* no folder yet */ }
      return { dir: DIR, files, served, missed, lastServed, pending: queue.size,
               notSaved: [...failed].map(([url, f]) => ({ url, reason: f.reason })) };
    },

    // GET/HEAD /media?u=<original url>. Videos need byte ranges to seek and loop.
    serve(req, res, url) {
      const hit = (req.method === "GET" || req.method === "HEAD") && isWebUrl(url) && find(url);
      if (!hit) { missed++; res.writeHead(404, { "cache-control": "no-store" }); return res.end(); }
      served++; lastServed = url;
      const size = fs.statSync(hit.file).size;
      const headers = { "content-type": hit.type, "accept-ranges": "bytes", "cache-control": "max-age=3600",
                        "x-content-type-options": "nosniff" };
      let start = 0, end = size - 1, status = 200;
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      if (range && (range[1] || range[2])) {
        if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
        else start = Math.max(0, size - Number(range[2]));
        if (start > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
        status = 206;
        headers["content-range"] = `bytes ${start}-${end}/${size}`;
      }
      headers["content-length"] = end - start + 1;
      res.writeHead(status, headers);
      if (req.method === "HEAD") return res.end();
      const stream = fs.createReadStream(hit.file, { start, end });
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    },
  };
}

module.exports = { createMediaStore };

/* ----------------------------------------------------------------- CLI */
if (require.main === module) {
  const [verb, a, b] = process.argv.slice(2);
  if (verb === "add" && isWebUrl(a) && b) {
    console.log(`saved ${save(a, fs.readFileSync(b))}`);
  } else if (verb === "import" && a) {
    let added = 0, kept = 0, missing = 0;
    for (const item of JSON.parse(fs.readFileSync(a, "utf8"))) {
      if (!item.file) { missing++; console.log(`no file for ${item.src}`); }
      else if (find(item.src)) kept++;
      else { save(item.src, fs.readFileSync(path.join(path.dirname(a), "gifs", item.file))); added++; }
    }
    console.log(`${added} added, ${kept} already there, ${missing} without a file -> ${DIR}`);
  } else {
    console.error("usage: node media-store.js add <original url> <file> | import <manifest.json>");
    process.exit(1);
  }
}
