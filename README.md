╔═══════════════════════════════════════════════════════╗
║     🎬 Puppeteer Recorder & Replay Server             ║
╚═══════════════════════════════════════════════════════╝

Server running on http://localhost:${PORT}

📌 Available endpoints:

  POST   /start-recording
         Body: { "url": "https://example.com" }
         Start recording browser interactions

  POST   /stop-recording
         Stop recording and save steps

  POST   /replay
         Replay all recorded steps

  GET    /steps
         View all recorded steps

  DELETE /steps
         Clear all recordings

💡 Example usage:
   curl -X POST http://localhost:${PORT}/start-recording \\
        -H "Content-Type: application/json" \\
        -d '{"url": "https://example.com"}'