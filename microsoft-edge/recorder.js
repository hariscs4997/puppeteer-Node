// Injects a lightweight recorder script into the browser
export async function handleRecording(page) {
  await page.exposeFunction("recordStep", (step) => {
    console.log("Recorded step:", step);
  });

  await page.evaluateOnNewDocument(() => {
    window.__recordedSteps = [];
    document.addEventListener("click", (e) => {
      const selector = e.target.outerHTML.slice(0, 100); // simple selector for demo
      window.__recordedSteps.push({
        type: "click",
        selector,
        timestamp: Date.now(),
      });
    });
    document.addEventListener("input", (e) => {
      window.__recordedSteps.push({
        type: "input",
        value: e.target.value,
        selector: e.target.outerHTML.slice(0, 100),
        timestamp: Date.now(),
      });
    });
  });
}
