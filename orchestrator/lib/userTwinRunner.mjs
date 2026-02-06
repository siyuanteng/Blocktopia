// orchestrator/lib/userTwinRunner.mjs
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

function deepReplace(v, map) {
  if (typeof v === "string") {
    let out = v;
    for (const [k, val] of Object.entries(map)) out = out.split(k).join(val);
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => deepReplace(x, map));
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = deepReplace(val, map);
    return o;
  }
  return v;
}

function makeRunId(caseId) {
  const base = (caseId || "").trim();
  return base || `case_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
}

async function readTextStrict(p) {
  if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
  const raw = await fsp.readFile(p, "utf-8");
  if (!raw || !raw.trim()) throw new Error(`File is empty: ${p}`);
  return raw;
}

function parseJsonStrict(raw, p) {
  try {
    return JSON.parse(raw);
  } catch (e) {
    const preview = raw.slice(0, 300);
    throw new Error(`Invalid JSON in: ${p}\n${e?.message || e}\n--- first 300 chars ---\n${preview}`);
  }
}

async function runNode(scriptAbsPath, argAbsPath, cwd) {
  return await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [scriptAbsPath, argAbsPath], {
      cwd,
      env: { ...process.env }, // includes GEMINI_API_KEY from dotenv
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d.toString()));
    p.stderr.on("data", (d) => (stderr += d.toString()));

    p.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Extractor failed (code=${code})\n${stderr || stdout}`));
    });
  });
}

export async function generateUserTwinJSON0({ caseId, userTwinText }) {
  const runId = makeRunId(caseId);
  const nowIso = new Date().toISOString();

  const orchestratorDir = process.cwd();                 // .../Blocktopia/orchestrator
  const blocktopiaDir = path.resolve(orchestratorDir, ".."); // .../Blocktopia

  // 1) run dir
  const runDir = path.resolve(orchestratorDir, ".runs", "userTwin", runId);
  await fsp.mkdir(runDir, { recursive: true });

  // 2) template (prefer orchestrator template; fallback extractor template)
  const tpl1 = path.resolve(orchestratorDir, "templates", "user.message.user_twin.template.json");
  const tpl2 = path.resolve(blocktopiaDir, "User-twin-extractor", "user.message.json");
  const tplPath = fs.existsSync(tpl1) ? tpl1 : tpl2;

  const tplRaw = await readTextStrict(tplPath);
  const tplObj = parseJsonStrict(tplRaw, tplPath);

  const injected = deepReplace(tplObj, {
    "__CASE_ID__": runId,
    "__USER_TWIN_TEXT__": userTwinText ?? "",
    "__NOW__": nowIso,
  });

  // ensure context.caseId exists (extractor uses it for output file name)
  injected.context = injected.context && typeof injected.context === "object" ? injected.context : {};
  injected.context.caseId = runId;
  if (!injected.context.now) injected.context.now = nowIso;

  // 3) write input message
  const inPath = path.join(runDir, "user.message.json");
  await fsp.writeFile(inPath, JSON.stringify(injected, null, 2), "utf-8");

  // 4) run extractor: node User-twin-extractor/node/index.mjs <inPath>
  if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_API_KEY.trim()) {
    throw new Error("Missing GEMINI_API_KEY. Create orchestrator/.env and set GEMINI_API_KEY=... then restart server.");
  }

  const extractorScript = path.resolve(blocktopiaDir, "User-twin-extractor", "node", "index.mjs");
  const { stdout, stderr } = await runNode(extractorScript, inPath, blocktopiaDir);

  // 5) extractor output path is fixed: User-twin-extractor/output.<caseId>.json
  const outPath = path.resolve(blocktopiaDir, "User-twin-extractor", `output.${runId}.json`);
  const outRaw = await readTextStrict(outPath);
  const json0 = parseJsonStrict(outRaw, outPath);

  return {
    runId,
    json0,
    artifacts: {
      templateUsed: tplPath,
      inputMessage: inPath,
      outputJson0: outPath,
      runDir,
    },
    logs: {
      stdout: (stdout || "").slice(-4000),
      stderr: (stderr || "").slice(-4000),
    },
  };
}
