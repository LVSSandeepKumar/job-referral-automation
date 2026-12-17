import { chromium } from "playwright";
import path from "path";

(async () => {
  const userDataDir = path.resolve("./browser-profile");

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: "chrome", // Helps pass Google's security checks
    viewport: { width: 1280, height: 800 },
    ignoreDefaultArgs: ["--enable-automation"], // Reduces bot detection
    args: ["--disable-blink-features=AutomationControlled"],
  });

  // Reuse the initial blank tab for Google
  const googlePage = context.pages()[0] || (await context.newPage());
  await googlePage.goto("https://accounts.google.com");

  // Open separate tabs for LinkedIn and Naukri
  const linkedinPage = await context.newPage();
  await linkedinPage.goto("https://www.linkedin.com/login");

  const naukriPage = await context.newPage();
  await naukriPage.goto("https://www.naukri.com/nlogin/login");

  console.log("Log into Google, LinkedIn, and Naukri in the opened tabs.");
  console.log("Close the browser window when finished to save your session.");

  context.on("close", () => process.exit(0));
})();