import fs from "fs";
import path from "path";

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (!v || v.startsWith("--")) throw new Error(`Missing value for --${k}`);
      out[k] = v;
      i++;
    }
  }
  return out;
}

function readJson(p) {
  const raw = fs.readFileSync(p, "utf-8");
  return JSON.parse(raw);
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf-8");
}

function indexByKey(arr) {
  const m = new Map();
  for (const it of Array.isArray(arr) ? arr : []) {
    if (it && typeof it.key === "string") m.set(it.key, it);
  }
  return m;
}

// Build a runtime user_twin object for World Compiler, driven only by mapping spec.
// No LLM calls. No use-case hardcoding.
function compileRuntimeUserTwin(inputTwin, template, spec) {
  const coreFacts = indexByKey(inputTwin.core_facts);
  const prefs = indexByKey(inputTwin.preferences);

  const caseId =
    template?.contextEvidence?.caseId ||
    inputTwin?.preferences?.[0]?.sourceCaseIds?.[0] ||
    "unknown_case";

  const taskType =
    template?.contextEvidence?.taskType ||
    "unknown_task_type";

  const runtime = {
    schemaVersion: "runtime_user_twin.v1",
    caseId,
    taskType,
    metrics: [],
    constraints: [],
    triggers: [],
    needs_confirmation: Array.isArray(inputTwin.needs_confirmation) ? inputTwin.needs_confirmation : [],
    evidence_index: Array.isArray(inputTwin.evidence_index) ? inputTwin.evidence_index : []
  };

  const mappings = Array.isArray(spec?.mappings) ? spec.mappings : [];

  for (const mp of mappings) {
    const section = mp?.from?.section;
    const fromKey = mp?.from?.key;
    const to = mp?.to || {};
    if (!section || !fromKey || !to.category || !to.key) continue;

    let src = null;
    if (section === "core_facts") src = coreFacts.get(fromKey);
    else if (section === "preferences") src = prefs.get(fromKey);

    if (!src) continue;

    const mappedItem = {
      key: to.key,
      kind: to.kind ?? src.kind ?? "note",
      valueObj: src.valueObj ?? {},
      valueType: to.valueType ?? src.valueType ?? "unknown",
      valueUnit: to.valueUnit ?? src.valueUnit ?? "unknown",
      confidence: typeof src.confidence === "number" ? src.confidence : 0.8,
      evidenceRefIds: Array.isArray(src.evidenceRefIds) ? src.evidenceRefIds : [],
      lastObservedAt: src.lastObservedAt ?? null
    };

    // Optional metric weight (deterministic)
    if (to.category === "metrics") {
      const w =
        (typeof to.weight === "number" ? to.weight :
          (typeof spec?.defaults?.metricWeight === "number" ? spec.defaults.metricWeight : null));
      if (typeof w === "number") mappedItem.weight = w;
      runtime.metrics.push(mappedItem);
    } else if (to.category === "constraints") {
      runtime.constraints.push(mappedItem);
    }
  }

  return runtime;
}

function main() {
  const args = parseArgs(process.argv);

  const inputPath = args.input;
  const templatePath = args.template;
  const specPath = args.spec;
  const outPath = args.out;
  const outTwinPath = args.outTwin; // optional

  if (!inputPath || !templatePath || !specPath || !outPath) {
    throw new Error(
      "Usage:\n" +
      "  node .\\scripts\\map_input_twin_to_world_message.mjs --input <inputTwin.json> --template <world.user.message.json> --spec <mapping.spec.json> --out <mapped.user.message.json> [--outTwin <runtime.user_twin.json>]\n"
    );
  }

  const inputTwin = readJson(inputPath);
  const template = readJson(templatePath);
  const spec = readJson(specPath);

  const runtimeUserTwin = compileRuntimeUserTwin(inputTwin, template, spec);

  // Inject into world compiler message (non-breaking additions)
  const mapped = { ...template, input_twin: inputTwin, user_twin: runtimeUserTwin };

  writeJson(outPath, mapped);
  console.log(`Wrote mapped message: ${outPath}`);

  if (outTwinPath) {
    writeJson(outTwinPath, runtimeUserTwin);
    console.log(`Wrote runtime user_twin: ${outTwinPath}`);
  }
}

try {
  main();
} catch (e) {
  console.error(String(e?.stack || e));
  process.exit(1);
}
