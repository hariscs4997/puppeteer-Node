import puppeteer from "puppeteer";
import fs from "fs";

export async function replayFlow(filePath) {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const steps = data.steps;
  const browser = await puppeteer.launch({ headless: false });
  const page = await browser.newPage();

  for (const step of steps) {
    console.log("Replaying:", step.type);
    switch (step.type) {
      case "click":
        await page.evaluate((selector) => {
          const el = document.querySelector(selector);
          if (el) el.click();
        }, step.selector);
        break;
      case "input":
        await page.evaluate((s) => {
          const el = document.querySelector(s.selector);
          if (el) el.value = s.value;
        }, step);
        break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  console.log("Replay finished");
  await browser.close();
}
