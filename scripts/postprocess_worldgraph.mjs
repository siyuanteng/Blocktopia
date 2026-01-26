#!/usr/bin/env node
/**
 * WorldGraph postprocess (contract enforcement)
 * - Fill missing token.severity from taskType.registry.json (required + default).
 * - Ensure every taskArea has regionId (default: "region_default").
 * - Enforce sourceMeta.url contract: only http/https; otherwise empty string (and stash raw in sourceMeta.note).
 *
 * Usage:
 *   node scripts/postprocess_worldgraph.mjs --in worldgraph.json --registry taskType.registry.json --out worldgraph.post.json
 */

import fs from "node:fs";
import path from "node:path";

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function readText(p) {
  return fs.readFileSync(p, "utf8");
}

function readJson(p) {
  const raw = readText(p);
  const txt = raw.replace(/^\uFEFF/, "").trim(); // strip BOM + surrounding whitespace
  if (!txt) {
    throw new Error(`[readJson] File is empty or whitespace-only: ${p}`);
  }
  try {
    return JSON.parse(txt);
  } catch (e) {
    const bytes = Buffer.byteLength(raw, "utf8");
    const head = txt.slice(0, 280).replace(/\s+/g, " ");
    const tail = txt.slice(-280).replace(/\s+/g, " ");
    throw new Error(
      `[readJson] Failed to parse JSON: ${p}\n` +
      `bytes=${bytes}\n` +
      `head="${head}"\n...\n` +
      `tail="${tail}"\n` +
      `parserError="${e?.message || e}"`
    );
  }
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function isValidHttpUrl(s) {
  if (!s || typeof s !== "string") return false;
  return /^https?:\/\//i.test(s.trim());
}

function sanitizeHttpUrlOrEmpty(s) {
  if (!s || typeof s !== "string") return "";
  const t = s.trim();
  return isValidHttpUrl(t) ? t : "";
}

function normalizeSourceMeta(sm) {
  const out = { ...(sm || {}) };
  const raw = (out.url ?? "").toString();
  const clean = sanitizeHttpUrlOrEmpty(raw);
  if (!clean && raw && raw.trim()) {
    out.note = out.note || raw.trim();
  }
  out.url = clean;
  return out;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--in") args.in = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--registry") args.registry = argv[++i];
    else if (a === "--help" || a === "-h") args.help = true;
  }
  return args;
}

function pickTaskTypeId(worldgraph) {
  // Prefer the first taskArea.taskType if present; otherwise null.
  const ta = Array.isArray(worldgraph?.taskAreas) ? worldgraph.taskAreas[0] : null;
  const tt = ta?.taskType || ta?.taskTypeId || null;
  return typeof tt === "string" && tt.trim() ? tt.trim() : null;
}

function resolveTokenSchema(registry, taskTypeId) {
  const global =
    registry?.tokenSchema ||
    {
      requiredFields: ["severity"],
      defaults: { severity: 3 },
      severityRules: [{ match: ".*", severity: 3 }]
    };

  const per =
    taskTypeId && registry?.taskTypes?.[taskTypeId]?.tokenSchema
      ? registry.taskTypes[taskTypeId].tokenSchema
      : null;

  return {
    requiredFields: per?.requiredFields || global.requiredFields || ["severity"],
    defaults: per?.defaults || global.defaults || { severity: 3 },
    severityRules:
      per?.severityRules ||
      global.severityRules ||
      [{ match: ".*", severity: Number((per?.defaults?.severity ?? global?.defaults?.severity ?? 3)) }]
  };
}

function severityForMetricKey(metricKey, tokenSchema) {
  const def = Number(tokenSchema?.defaults?.severity ?? 3);
  const mk = typeof metricKey === "string" ? metricKey : "";
  const rules = Array.isArray(tokenSchema?.severityRules) ? tokenSchema.severityRules : [];
  for (const r of rules) {
    try {
      const re = new RegExp(r.match);
      if (re.test(mk)) return Number(r.severity);
    } catch {
      // ignore bad regex
    }
  }
  return def;
}

function hasValidSeverity(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 5;
}

function postprocess(worldgraph, registry) {
  const out = worldgraph;

  // TaskAreas: regionId default
  if (Array.isArray(out.taskAreas)) {
    for (const ta of out.taskAreas) {
      if (!ta.regionId || typeof ta.regionId !== "string" || !ta.regionId.trim()) {
        ta.regionId = "region_default";
      }
    }
  }

  // Regions: ensure region_default exists if taskAreas exist
  if (Array.isArray(out.taskAreas) && out.taskAreas.length) {
    if (!Array.isArray(out.regions)) out.regions = [];
    const hasDefault = out.regions.some(r => r && r.id === "region_default");
    if (!hasDefault) {
      out.regions.push({
        id: "region_default",
        label: "Chicago Area",
        biome: "urban",
        anchor: { x: 0, y: 0 },
        sceneTheme: "city_standard"
      });
    }
  }

  // Evidence: normalize urls
  if (Array.isArray(out.evidence)) {
    for (const ev of out.evidence) {
      if (ev && ev.sourceMeta) ev.sourceMeta = normalizeSourceMeta(ev.sourceMeta);
    }
  }

  // Token severity fill
  const taskTypeId = pickTaskTypeId(out);
  const tokenSchema = resolveTokenSchema(registry, taskTypeId);

  if (Array.isArray(out.blocks)) {
    for (const b of out.blocks) {
      if (!b || !Array.isArray(b.tokens)) continue;
      for (const t of b.tokens) {
        if (!t) continue;
        if (!hasValidSeverity(t.severity)) {
          const mk = t.metricKey || t.meterKey || "";
          t.severity = severityForMetricKey(mk, tokenSchema);
        }
      }
    }
  }

  return out;
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log(`Usage:
  node scripts/postprocess_worldgraph.mjs --in <worldgraph.json> --registry <taskType.registry.json> [--out <worldgraph.post.json>]`);
    process.exit(0);
  }
  if (!args.in || !args.registry) {
    die("Missing args. Require --in <worldgraph.json> --registry <taskType.registry.json> [--out <out.json>]");
  }

  const inPath = path.resolve(process.cwd(), args.in);
  const regPath = path.resolve(process.cwd(), args.registry);
  const outPath = path.resolve(
    process.cwd(),
    args.out || args.in.replace(/\.json$/i, ".post.json")
  );

  if (!fs.existsSync(inPath)) die(`Input not found: ${inPath}`);
  if (!fs.existsSync(regPath)) die(`Registry not found: ${regPath}`);

  const wg = readJson(inPath);      // <-- your stack trace pointed here
  const registry = readJson(regPath);

  const post = postprocess(wg, registry);
  writeJson(outPath, post);
  console.log(`Postprocessed → ${outPath}`);
}

main();
