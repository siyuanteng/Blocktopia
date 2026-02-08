#!/usr/bin/env node
/**
 * Blocktopia Evidence Pack Extractor - local static server + CORS proxy (GET/POST)
 *
 * Usage:
 *   node proxy.mjs
 * Then open:
 *   http://127.0.0.1:8788/
 *
 * The frontend can call:
 *   /proxy?url=<ENCODED_UPSTREAM_URL>
 * and this server will fetch the upstream resource and return it with permissive CORS headers.
 *
 * Notes:
 * - Designed for local/dev only. Do NOT deploy publicly.
 * - For Overpass, POST is strongly recommended (body: data=<overpassQL>).
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT ? Number(process.env.PORT) : 8788;
function resolveIndexFile(){
  const fromEnv = (process.env.INDEX_FILE || process.env.INDEX || "").trim();
  if(fromEnv){
    const p = path.isAbsolute(fromEnv) ? fromEnv : path.join(__dirname, fromEnv);
    if(fs.existsSync(p)) return p;
    console.warn(`[proxy] INDEX_FILE env points to missing file: ${p}`);
  }

  const p0 = path.join(__dirname, "index.html");
  if(fs.existsSync(p0)) return p0;

  // Fallback: pick the first HTML file that looks like an index (e.g. index.milestoneB.html)
  try{
    const files = fs.readdirSync(__dirname);
    const cand = files
      .filter(f => /\.html?$/i.test(f))
      .sort((a,b)=>{
        const ia = /^index/i.test(a) ? 0 : 1;
        const ib = /^index/i.test(b) ? 0 : 1;
        if(ia !== ib) return ia - ib;
        return a.localeCompare(b);
      })[0];
    if(cand){
      const p = path.join(__dirname, cand);
      if(fs.existsSync(p)) return p;
    }
  }catch(_e){}

  // Last resort: keep index.html even if missing (will 404 on request)
  return p0;
}

const INDEX_FILE = resolveIndexFile();

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "*");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function send(res, status, body, headers = {}) {
  setCors(res);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.statusCode = status;
  if (body === null || body === undefined) return res.end();
  if (Buffer.isBuffer(body)) return res.end(body);
  return res.end(String(body));
}

function guessContentType(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "text/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".svg") return "image/svg+xml; charset=utf-8";
  return "application/octet-stream";
}

async function readBody(req, limitBytes = 2 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limitBytes) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sanitizeUpstreamUrl(u) {
  const url = new URL(u);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http/https upstream URLs are allowed");
  }
  return url.toString();
}

function filterForwardHeaders(h) {
  const drop = new Set([
    "host",
    "connection",
    "content-length",
    "accept-encoding",
    "origin",
    "referer",
    "sec-fetch-mode",
    "sec-fetch-site",
    "sec-fetch-dest",
    "sec-fetch-user",
    "upgrade-insecure-requests"
  ]);
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    const kk = String(k).toLowerCase();
    if (drop.has(kk)) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  if (!out["Accept"] && !out["accept"]) out["Accept"] = "*/*";
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || `127.0.0.1:${PORT}`;
    const reqUrl = new URL(req.url || "/", `http://${host}`);

    if (req.method === "OPTIONS") {
      return send(res, 204, "", { "Content-Type": "text/plain; charset=utf-8" });
    }

    if (reqUrl.pathname === "/health") {
      return send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json; charset=utf-8" });
    }

    if (reqUrl.pathname === "/proxy") {
      const upstreamRaw = reqUrl.searchParams.get("url");
      if (!upstreamRaw) {
        return send(res, 400, JSON.stringify({ error: "Missing url param" }), { "Content-Type": "application/json; charset=utf-8" });
      }

      let upstream;
      try { upstream = sanitizeUpstreamUrl(upstreamRaw); }
      catch (e) {
        return send(res, 400, JSON.stringify({ error: String(e?.message || e) }), { "Content-Type": "application/json; charset=utf-8" });
      }

      const method = (req.method || "GET").toUpperCase();
      const forwardHeaders = filterForwardHeaders(req.headers);

      let bodyBuf = null;
      if (!["GET", "HEAD"].includes(method)) {
        bodyBuf = await readBody(req);
      }

      const upstreamResp = await fetch(upstream, {
        method,
        headers: forwardHeaders,
        body: bodyBuf
      });

      const respBuf = Buffer.from(await upstreamResp.arrayBuffer());
      const ct = upstreamResp.headers.get("content-type") || "application/octet-stream";
      const cc = upstreamResp.headers.get("cache-control") || "";

      const extra = { "Content-Type": ct };
      if (cc) extra["Cache-Control"] = cc;

      return send(res, upstreamResp.status, respBuf, extra);
    }

    // Static file serving (index.html + same-folder assets)
    let filePath;
    if (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html") {
      filePath = INDEX_FILE;
    } else {
      const rel = reqUrl.pathname.replace(/^\/+/, "");
      if (rel.includes("..")) return send(res, 400, "Bad path", { "Content-Type": "text/plain; charset=utf-8" });
      filePath = path.join(__dirname, rel);
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      return send(res, 404, "Not Found", { "Content-Type": "text/plain; charset=utf-8" });
    }

    const data = fs.readFileSync(filePath);
    return send(res, 200, data, { "Content-Type": guessContentType(filePath) });

  } catch (e) {
    return send(res, 500, `Server error: ${e?.message || String(e)}`, { "Content-Type": "text/plain; charset=utf-8" });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Blocktopia local server running: http://127.0.0.1:${PORT}/`);
  console.log(`Serving: ${INDEX_FILE}`);
  console.log(`Proxy endpoint: http://127.0.0.1:${PORT}/proxy?url=https://example.com/`);
});
