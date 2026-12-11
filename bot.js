// import puppeteer from "puppeteer-core";
import puppeteer from "puppeteer";

import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import axios from "axios";
import fs from "fs";
import path from "path";

// ─────────────────────────────────────────────────────────────────
// Configuration & CLI Arguments
// ─────────────────────────────────────────────────────────────────
const argv = yargs(hideBin(process.argv))
  .option("email", { alias: "e", type: "string", demandOption: true })
  .option("password", { alias: "p", type: "string", demandOption: true })
  .option("increment", { alias: "i", type: "number", default: 5000 })
  .option("targets", { alias: "t", type: "string", demandOption: true, describe: "JSON string of targets" })
  .help()
  .alias("help", "h").argv;

const TARGETS = JSON.parse(argv.targets);

// ─────────────────────────────────────────────────────────────────
// Logging Setup
// ─────────────────────────────────────────────────────────────────
const logDir = "logs";
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir);

const log = (vehicleId, msg, type = "INFO") => {
  const timestamp = new Date().toLocaleTimeString();
  const formatted = `[${timestamp}] [Vehicle ${vehicleId}] [${type}] ${msg}`;
  console.log(formatted);
  fs.appendFileSync(path.join(logDir, `vehicle-${vehicleId}.log`), formatted + "\n");
};

// ─────────────────────────────────────────────────────────────────
// Core Logic
// ─────────────────────────────────────────────────────────────────

const getLivePrice = async (productId) => {
  try {
    const url = `https://c87a7ceb34aa02.app.lhr.life/wp-json/wc/store/v1/products/${productId}`;
    const response = await axios.get(url, { timeout: 3000 });
    return parseFloat(response.data.prices.price);
  } catch (error) {
    return null;
  }
};

const login = async (page, email, password) => {
  console.log("Logging in to master session...");
  await page.goto("https://c87a7ceb34aa02.app.lhr.life/my-account", {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });

  await page.waitForSelector("#username", { visible: true });
  await page.type("#username", email, { delay: 50 });
  await page.waitForSelector("#password", { visible: true });
  await page.type("#password", password, { delay: 50 });

  await page.click('[name="login"]');
  await page.waitForNavigation({ waitUntil: "domcontentloaded" });

  if (page.url().includes("my-account")) {
    console.log("Logged in successfully.");
  } else {
    throw new Error("Login failed. Check credentials or WAF block.");
  }
};

const runVehicleBot = async (browser, target, index) => {
  const { id, url, max_bid, name } = target;

  // 1. STAGGER THE START: Wait index * 500ms before starting this tab
  await new Promise(r => setTimeout(r, index * 1500));

  log(id, `Starting bot for ${name}. Max Bid: ${max_bid}`);

  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 768 });

  // 2. GET THE REAL END TIME FROM THE PAGE
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

  const auctionEndTime = await page.evaluate(() => {
    const timeEl = document.getElementById('time');
    return timeEl ? parseInt(timeEl.getAttribute('data-finish-time')) : null;
  });

  if (!auctionEndTime) {
    log(id, `Could not find finish time. Aborting.`, "ERROR");
    return;
  }

  log(id, `Auction ends at ${new Date(auctionEndTime * 1000).toLocaleTimeString()}`);

  const sniperWindow = 1800;
  let myLastBid = 0;

  while (true) {
    const now = Math.floor(Date.now() / 1000);
    const timeRemaining = auctionEndTime - now;

    if (timeRemaining <= 0) {
      log(id, `Auction ended.`, "SUCCESS");
      break;
    }

    if (timeRemaining > sniperWindow) {
      // Log every 10 seconds instead of 5 to reduce spam
      if (timeRemaining % 10 === 0) {
        log(id, `Waiting for sniper window. Time left: ${timeRemaining}s`);
      }
      await new Promise(r => setTimeout(r, 1000));
      continue;
    }

    // --- WE ARE IN THE SNIPER WINDOW ---
    const currentPrice = await getLivePrice(id);
    if (currentPrice === null) {
      await new Promise(r => setTimeout(r, 500));
      continue;
    }

    if (currentPrice === myLastBid) {
      log(id, `We are winning at ${currentPrice}. Waiting...`, "INFO");
      await new Promise(r => setTimeout(r, 1000));
      continue;
    }

    // Random increment between 5,000 and 8,000, rounded to 100s
    const rawIncrement = Math.floor(Math.random() * 3001) + argv.increment;
    const randomIncrement = Math.floor(rawIncrement / 100) * 100;
    const nextBid = currentPrice + randomIncrement;

    if (nextBid > max_bid) {
      log(id, `Outbudgeted. Current: ${currentPrice}, Max: ${max_bid}`, "ERROR");
      break;
    }

    log(id, `Outbid. Firing bid: ${nextBid} (Increment: +${randomIncrement})`);

    log(id, `Outbid. Firing bid: ${nextBid}`);

    try {
      // 1. Bring the tab to the front so Chrome doesn't throttle the UI
      await page.bringToFront();

      // 2. Reload to get the latest DOM state (nonce, etc)
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });

      // 3. Clear input and type
      await page.focus("#_actual_bid");
      await page.keyboard.down("Control");
      await page.keyboard.press("A");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type("#_actual_bid", nextBid.toString(), { delay: 10 });
      
      // 4. Click the Bid button
      await page.click(".ywcact-auction-confirm");
      
      // 5. Wait for modal and click confirm
      await page.waitForSelector(".ywcact-modal-button-confirm-bid", { timeout: 3000 });
      const buttons = await page.$$(".ywcact-modal-button-confirm-bid");
      
      if (buttons.length >= 2) {
        await buttons[1].click({ delay: 10 });
        
        // *** LOCK IN THE STATE ***
        // Only update myLastBid AFTER we click the confirm button
        myLastBid = nextBid;
        log(id, `Fired bid for ${nextBid} KES. Locking in state.`, "SUCCESS");
      }

      // 6. Wait for the server to process before moving to the next tab
      await new Promise(r => setTimeout(r, 1000)); 

    } catch (err) {
      log(id, `DOM Error: ${err.message}. Retrying...`, "ERROR");
      await new Promise(r => setTimeout(r, 1000)); 
    }

  }
};
// ─────────────────────────────────────────────────────────────────
// Main Execution
// ─────────────────────────────────────────────────────────────────
const run = async () => {
  const browser = await puppeteer.launch({
    // executablePath: "/usr/bin/google-chrome",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      // THE CRUCIAL FLAGS:
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-dev-shm-usage", // <-- PREVENTS CRASHES
      "--single-process"    
    ],
    headless: "new",
  });

  const masterPage = await browser.newPage();
  await login(masterPage, argv.email, argv.password);
  await masterPage.close();

  // Pass the index to stagger the starts
  const botPromises = TARGETS.map((target, index) => runVehicleBot(browser, target, index));

  await Promise.all(botPromises);

  console.log("All target vehicles processed. Closing browser.");
  await browser.close();
};
run().catch(console.error);