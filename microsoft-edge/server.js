import express from "express";
import { WebSocketServer } from "ws";
import puppeteer from "puppeteer";
import { handleRecording } from "./recorder.js";
import { replayFlow } from "./replayer.js";
import fs from "fs";

const app = express();
app.use(express.json());
const PORT = 4000;

let browser, page;

// Start Puppeteer browser
app.post("/start", async (req, res) => {
  const { url } = req.body;
  browser = await puppeteer.launch({
    headless: false, // set true for server use
    args: ["--no-sandbox", "--disable-setuid-sandbox"]
  });
  page = await browser.newPage();
  await page.goto(url);

  // Inject recorder listeners
  await handleRecording(page);

  res.json({ message: "Browser started", url });
});

// Stop and save recorded steps
app.get("/stop", async (req, res) => {
  const steps = await page.evaluate(() => window.__recordedSteps || []);
  fs.writeFileSync("recording.json", JSON.stringify({ steps }, null, 2));
  await browser.close();
  res.json({ message: "Recording saved", stepsCount: steps.length });
});

// Replay recorded steps
app.get("/replay", async (req, res) => {
  await replayFlow("recording.json");
  res.json({ message: "Replay completed" });
});

app.listen(PORT, () => console.log(`✅ Server running on port ${PORT}`));
