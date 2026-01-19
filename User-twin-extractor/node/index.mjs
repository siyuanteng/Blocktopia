// User-twin-extractor/node/index.mjs
import fs from "fs";
import path from "path";
import Ajv from "ajv";
import { GoogleGenAI } from "@google/genai";
import { fileURLToPath } from "url";

// ----------------------------
// 0) Helpers
// ----------------------------
function readTextOrThrow(p) {
  if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
  return fs.readFileSync(p, "utf-8");
}

function readJsonOrThrow(p) {
  const raw = readTextOrThrow(p);
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`Invalid JSON in ${p}: ${e.message}`);
  }
}

function stripMarkdownFences(s) {
  const t = (s ?? "").trim();
  if (!t.startsWith("```")) return t;
  // Remove starting ```lang and ending ```
  return t
    .replace(/^```[a-zA-Z0-9_-]*\s*/i, "")
    .replace(/```$/i, "")
    .trim();
}

// ----------------------------
// 1) API Key
// ----------------------------
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  throw new Error(
    "Missing GEMINI_API_KEY. In PowerShell: $env:GEMINI_API_KEY=\"<your_key>\""
  );
}

// ----------------------------
// 2) Resolve paths (Windows-safe)
// ----------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// node/ -> user-twin-extractor/
const extractorDir = path.resolve(__dirname, "..");

const systemPath = path.join(extractorDir, "system.md");
const defaultUserMsgPath = path.join(extractorDir, "user.message.json");
const schemaPath = path.join(extractorDir, "output.structure.json");

// CLI arg: optional path to a testcase user message json
// Example: node .\index.mjs ..\testcases\case_01_housing_min.json
const argPath = process.argv[2];
const resolvedUserMsgPath = argPath
  ? path.resolve(process.cwd(), argPath)
  : defaultUserMsgPath;

// ----------------------------
// 3) Load files
// ----------------------------
const systemInstruction = readTextOrThrow(systemPath).trim();
const userMessageObj = readJsonOrThrow(resolvedUserMsgPath);
const responseSchema = readJsonOrThrow(schemaPath);

// ----------------------------
// 4) Choose model (Gemini 3 Flash Preview from your ListModels output)
// ----------------------------
const MODEL = "models/gemini-3-flash-preview";

// ----------------------------
// 5) Call Gemini API (Structured outputs binding)
// ----------------------------
const ai = new GoogleGenAI({ apiKey });

let resp;
try {
  resp = await ai.models.generateContent({
    model: MODEL,
    systemInstruction,
    contents: [
      {
        role: "user",
        parts: [{ text: JSON.stringify(userMessageObj) }]
      }
    ],
    // IMPORTANT: @google/genai v1.37.0 uses `config` for generation settings.
    config: {
      responseMimeType: "application/json",
      responseSchema
    }
  });
} catch (e) {
  console.error("Gemini API call failed.");
  // SDK throws ApiError with JSON in message; print best effort
  console.error(e?.message || e);
  throw e;
}

// ----------------------------
// 6) Parse output JSON
// ----------------------------
const rawText = resp.text ?? "";
const cleaned = stripMarkdownFences(rawText);

let out;
try {
  out = JSON.parse(cleaned);
} catch (e) {
  console.error("Model did not return valid JSON. Raw response text below:");
  console.error(rawText);
  throw e;
}

// ----------------------------
// 7) Validate against response schema (AJV)
// ----------------------------
const ajv = new Ajv({ allErrors: true, strict: false });
const validate = ajv.compile(responseSchema);

const ok = validate(out);
if (!ok) {
  console.error("Schema validation failed:");
  console.error(validate.errors);
  console.error("Output JSON (pretty):");
  console.error(JSON.stringify(out, null, 2));
  process.exit(1);
}

// ----------------------------
// 8) Write output file (named by caseId when possible)
// ----------------------------
const caseId =
  userMessageObj?.context?.caseId ||
  userMessageObj?.taskContext?.caseId ||
  "unknown_case";

const outPath = path.join(extractorDir, `output.${caseId}.json`);
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), "utf-8");

console.log(`OK: wrote ${outPath}`);
console.log(`Used input: ${resolvedUserMsgPath}`);
console.log(`Model: ${MODEL}`);
