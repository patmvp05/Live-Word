import { chromium } from "playwright";
import { spawn } from "child_process";
import path from "path";

// Sleep helper
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runFuzzTest() {
  console.log("=== STARTING MONKEY FUZZ TEST ===");

  // 1. Start the LiveWord Server in the background
  console.log("Starting LiveWord server...");
  const serverProcess = spawn("node", ["dist/server.cjs"], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: "production" }
  });

  serverProcess.stdout.on("data", (data) => {
    const text = data.toString();
    console.log(`[Server Stdout] ${text.trim()}`);
  });

  serverProcess.stderr.on("data", (data) => {
    console.error(`[Server Stderr] ${data.toString().trim()}`);
  });

  // Wait for server to start
  await sleep(3000);

  const browser = await chromium.launch({ 
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream'
    ]
  });
  
  // Track any errors
  let browserErrors = [];
  let consoleErrors = [];

  try {
    // 2. Open Host Browser
    console.log("Opening Host browser tab...");
    const hostContext = await browser.newContext({
      permissions: ['microphone']
    });
    const hostPage = await hostContext.newPage();
    hostPage.on("dialog", dialog => dialog.dismiss());

    hostPage.on("pageerror", (err) => {
      console.error(`[Host Page Error] ${err.message}`);
      browserErrors.push(`Host Page Error: ${err.message}`);
    });

    hostPage.on("console", (msg) => {
      if (msg.type() === "error") {
        console.error(`[Host Console Error] ${msg.text()}`);
        consoleErrors.push(`Host Console: ${msg.text()}`);
      }
    });

    await hostPage.goto("http://localhost:3000?role=broadcaster");
    await sleep(2000);

    // Get the Room Code
    const activeRoomCodeText = await hostPage.locator("div:has-text('LW-')").last().innerText();
    const cleanRoomCode = activeRoomCodeText.match(/LW-([A-Z0-9]+)/)?.[1];
    
    if (!cleanRoomCode) {
      throw new Error(`Failed to retrieve Room Code from Host View. Found: ${activeRoomCodeText}`);
    }
    console.log(`Successfully generated Room Code: ${cleanRoomCode}`);

    // Click "Start Broadcasting" to trigger the fallback translation loop
    console.log("Toggling Broadcaster Live Stream...");
    await hostPage.click("button:has-text('START BROADCASTING')");
    await sleep(1000);

    // 3. Open Listener Browser
    console.log("Opening Listener browser tab...");
    const listenerContext = await browser.newContext({
      permissions: ['microphone']
    });
    const listenerPage = await listenerContext.newPage();
    listenerPage.on("dialog", dialog => dialog.dismiss());

    listenerPage.on("pageerror", (err) => {
      console.error(`[Listener Page Error] ${err.message}`);
      browserErrors.push(`Listener Page Error: ${err.message}`);
    });

    listenerPage.on("console", (msg) => {
      if (msg.type() === "error") {
        console.error(`[Listener Console Error] ${msg.text()}`);
        consoleErrors.push(`Listener Console: ${msg.text()}`);
      }
    });

    await listenerPage.goto(`http://localhost:3000?channel=${cleanRoomCode}`);
    await sleep(2500);

    // Click "Join & Enable Audio"
    console.log("Clicking Join & Enable Audio...");
    await listenerPage.click("button:has-text('JOIN & ENABLE AUDIO')");
    await sleep(2000);

    // 4. Perform Monkey Fuzzing Interactions (15 iterations)
    console.log("Executing random fuzzer actions...");
    const languages = ["SPANISH", "VIETNAMESE", "KOREAN", "CHINESE", "ENGLISH"];
    const actions = [
      // Select random language
      async () => {
        const lang = languages[Math.floor(Math.random() * languages.length)];
        console.log(`[Fuzz Action] Selecting Language: ${lang}`);
        await listenerPage.click(`button:has-text('${lang}')`);
      },
      // Cycle font size
      async () => {
        console.log("[Fuzz Action] Cycling Font Size...");
        await listenerPage.click("button:has-text('Size:')");
      },
      // Toggle Voice ON/OFF
      async () => {
        console.log("[Fuzz Action] Toggling Speech Voice...");
        await listenerPage.click("button:has-text('Voice')");
      },
      // Toggle Show/Hide English original transcript
      async () => {
        console.log("[Fuzz Action] Toggling Show/Hide Original English text...");
        await listenerPage.click("button:has-text('English')");
      }
    ];

    for (let i = 0; i < 15; i++) {
      const action = actions[Math.floor(Math.random() * actions.length)];
      try {
        await action();
      } catch (e) {
        console.warn(`[Fuzz Action Warn] Interaction skipped: ${e.message}`);
      }
      await sleep(1500); // Wait between actions
    }

    // 5. Let the simulation run for a bit to check for incoming fallback translations
    console.log("Waiting for incoming translations to render...");
    await sleep(5000);

    // Verify translations rendered on screen
    const messagesCount = await listenerPage.locator(".p-4.rounded-2xl").count();
    console.log(`Total translation items rendered on listener feed: ${messagesCount}`);

    if (messagesCount === 0) {
      browserErrors.push("Zero translation messages were rendered on the listener view.");
    }

  } catch (err) {
    console.error("Fuzz test encountered exception:", err);
    browserErrors.push(`Exception: ${err.message}`);
  } finally {
    console.log("Closing browser...");
    await browser.close();

    console.log("Terminating server process...");
    serverProcess.kill();
    await sleep(1000);
  }

  console.log("\n=== FUZZ TEST SUMMARY ===");
  if (browserErrors.length === 0 && consoleErrors.length === 0) {
    console.log("✅ SUCCESS: No errors or exceptions found during fuzzing!");
    process.exit(0);
  } else {
    console.error("❌ FAILED: Found errors during fuzzing:");
    browserErrors.forEach((e) => console.error(`  - ${e}`));
    consoleErrors.forEach((e) => console.error(`  - ${e}`));
    process.exit(1);
  }
}

runFuzzTest();
