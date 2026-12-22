import fs from "fs-extra";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import { ensurePerfectVenturesDir, getNaukriSessionPath } from "../storage/session.js";
import { naukriChromeProfileDir } from "../config.js";

const NAUKRI_LOGIN = "https://www.naukri.com/recruit/login";
const RESDEX_HOME = "https://resdex.naukri.com/v3/";
const LOGIN_TIMEOUT_MS = 300_000;

function isLoginLikePage(url: string, bodyText: string): boolean {
  if (/recruit\/login|RPAuthenticate/i.test(url)) return true;
  if (/enter registered email|enter password|register\/log in/i.test(bodyText)) return true;
  return false;
}

function isLoggedIn(url: string): boolean {
  if (/recruit\/login/i.test(url)) return false;
  if (/resdex\.naukri\.com/i.test(url)) return true;
  if (/recruit\.naukri\.com\/mnr/i.test(url)) return true;
  if (/recruit\.naukri\.com/i.test(url) && !/login/i.test(url)) return true;
  return false;
}

function isNaukriLauncherBlock(bodyText: string): boolean {
  return (
    /require Naukri Launcher to log in/i.test(bodyText) ||
    (/Naukri Launcher/i.test(bodyText) && /Download Naukri Launcher/i.test(bodyText))
  );
}

async function readPageBody(page: Page): Promise<string> {
  return page.locator("body").innerText().catch(() => "");
}

/** Kill leftover agent Chrome so Login Naukri can open a fresh window. */
function releaseChromeProfile(profileDir: string): void {
  const marker = `user-data-dir=${profileDir}`;
  try {
    if (process.platform === "win32") {
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: "ignore", windowsHide: true },
      );
    } else {
      spawnSync("pkill", ["-f", marker], { stdio: "ignore" });
    }
  } catch {
    // ignore
  }
  spawnSync(process.platform === "win32" ? "timeout" : "sleep", process.platform === "win32" ? ["/t", "1", "/nobreak"] : ["1"], {
    stdio: "ignore",
    windowsHide: true,
  });
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try {
      fs.removeSync(path.join(profileDir, name));
    } catch {
      // ignore
    }
  }
}

async function findLoggedInPage(context: BrowserContext): Promise<Page | null> {
  const pages = context.pages().filter((p) => !p.isClosed());
  const ordered = [...pages].reverse();

  for (const page of ordered) {
    const url = page.url();
    if (!/resdex\.naukri\.com/i.test(url)) continue;
    const bodyText = await readPageBody(page);
    if (isNaukriLauncherBlock(bodyText)) continue;
    if (!isLoginLikePage(url, bodyText)) return page;
  }

  for (const page of ordered) {
    const url = page.url();
    const bodyText = await readPageBody(page);
    if (isNaukriLauncherBlock(bodyText)) continue;
    if (isLoggedIn(url) && !isLoginLikePage(url, bodyText)) return page;
  }
  return null;
}

async function anyPageShowsLauncher(context: BrowserContext): Promise<boolean> {
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    if (isNaukriLauncherBlock(await readPageBody(page))) return true;
  }
  return false;
}

async function keepOnlyPage(context: BrowserContext, keep: Page): Promise<void> {
  for (const extra of context.pages()) {
    if (extra === keep || extra.isClosed()) continue;
    await extra.close().catch(() => undefined);
  }
}

async function finishLogin(context: BrowserContext, page: Page): Promise<void> {
  await page.bringToFront().catch(() => undefined);

  if (!/resdex\.naukri\.com/i.test(page.url())) {
    await page
      .goto(RESDEX_HOME, { waitUntil: "domcontentloaded", timeout: 60_000 })
      .catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1500));
  }

  await keepOnlyPage(context, page);

  const statePath = getNaukriSessionPath();
  await context.storageState({ path: statePath });
  console.log(`Login saved to Chrome profile: ${naukriChromeProfileDir}`);
  console.log(`Backup session: ${statePath}`);
  console.log(`Active tab: ${page.url()}`);
  console.log("You can close this Chrome window — Start the agent, then queue a Naukri fetch.");
  await context.close();
}

/**
 * Launch headed Chrome with a persistent profile, wait for manual login
 * (including login that opens Resdex in a new tab), save backup storage state.
 */
export async function connectNaukri(startUrl?: string): Promise<void> {
  await ensurePerfectVenturesDir();
  await fs.ensureDir(naukriChromeProfileDir);

  // Previous Login Naukri / fetch often leaves Chrome locking this profile.
  releaseChromeProfile(naukriChromeProfileDir);

  const profileOptions = {
    headless: false,
    acceptDownloads: true,
    locale: "en-IN",
    timezoneId: "Asia/Kolkata",
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-infobars",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  };

  const context = await chromium
    .launchPersistentContext(naukriChromeProfileDir, {
      ...profileOptions,
      channel: "chrome",
    })
    .catch(async (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Opening in existing browser session|profile is already in use/i.test(msg)) {
        console.log("Profile still locked — forcing Chrome closed and retrying…");
        releaseChromeProfile(naukriChromeProfileDir);
        return chromium.launchPersistentContext(naukriChromeProfileDir, {
          ...profileOptions,
          channel: "chrome",
        });
      }
      console.log(`Google Chrome not available (${msg}) — trying bundled Chromium…`);
      return chromium
        .launchPersistentContext(naukriChromeProfileDir, profileOptions)
        .catch(() => {
          throw new Error(
            "Could not launch a browser for Naukri login.\n" +
              "Install Google Chrome (https://www.google.com/chrome/), then click Login Naukri again.",
          );
        });
    });

  let page = context.pages()[0] ?? (await context.newPage());
  await keepOnlyPage(context, page);

  let finishing = false;

  context.on("page", (newPage) => {
    console.log(`[naukri-login] New tab opened: ${newPage.url() || "(loading…)"}`);
    void (async () => {
      await newPage.waitForLoadState("domcontentloaded").catch(() => undefined);
      // Resdex often redirects a few times after login.
      for (let i = 0; i < 15 && !finishing && !newPage.isClosed(); i++) {
        const url = newPage.url();
        const bodyText = await readPageBody(newPage);
        if (isNaukriLauncherBlock(bodyText)) return;
        if (isLoggedIn(url) && !isLoginLikePage(url, bodyText)) {
          finishing = true;
          page = newPage;
          await finishLogin(context, page);
          return;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    })().catch((err) => {
      console.log(
        `[naukri-login] Failed to adopt new tab: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  });

  const url = startUrl?.trim() || NAUKRI_LOGIN;

  console.log("\n=== Naukri manual login ===");
  console.log("Sign in to Naukri Recruiter in the Chrome window that opened.");
  console.log("If a second tab opens with Resdex, switch to it — the agent will detect it and finish.");
  console.log(`Profile: ${naukriChromeProfileDir}`);
  console.log(`Opening: ${url}\n`);

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120_000 });

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let warnedLauncher = false;

  while (Date.now() < deadline) {
    if (finishing) return;

    if (await anyPageShowsLauncher(context)) {
      if (!warnedLauncher) {
        warnedLauncher = true;
        console.log(
          "\n⚠ Naukri is asking for “Naukri Launcher”.\n" +
            "  Close the Download dialog and stay in THIS Chrome window.\n" +
            "  Do not switch to your everyday Chrome — the agent cannot use that session.\n",
        );
      }
    }

    const loggedInPage = await findLoggedInPage(context);
    if (loggedInPage) {
      finishing = true;
      page = loggedInPage;
      await finishLogin(context, page);
      return;
    }

    // Progress log so the desktop UI shows what tabs Playwright sees.
    const tabs = context
      .pages()
      .filter((p) => !p.isClosed())
      .map((p) => p.url() || "about:blank");
    if (tabs.length > 1) {
      console.log(`[naukri-login] Watching ${tabs.length} tabs: ${tabs.join(" | ")}`);
    }

    await new Promise((r) => setTimeout(r, 1000));
  }

  await context.close();
  throw new Error(`Naukri login timed out after ${LOGIN_TIMEOUT_MS / 1000}s`);
}

export function getNaukriSessionConfig(): { sessionDir: string; storageStateFile: string } {
  return {
    sessionDir: naukriChromeProfileDir,
    storageStateFile: "Default",
  };
}
