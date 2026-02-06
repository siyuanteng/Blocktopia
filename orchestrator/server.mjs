import "dotenv/config";
import express from "express";
import cors from "cors";
import { generateUserTwinJSON0 } from "./lib/userTwinRunner.mjs";

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

app.get("/", (_req, res) => {
  res.type("text").send("orchestrator ok");
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/user-twin", async (req, res) => {
  try {
    const { caseId, userTwinText } = req.body || {};
    if (!userTwinText || typeof userTwinText !== "string") {
      return res.status(400).json({
        error: "userTwinText is required and must be a string"
      });
    }

    const result = await generateUserTwinJSON0({ caseId, userTwinText });
    return res.json(result);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e?.message || String(e) });
  }
});

const port = Number(process.env.PORT || 8787);
app.listen(port, () => {
  console.log(`[orchestrator] listening on http://127.0.0.1:${port}`);
});
