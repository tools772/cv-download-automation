import path from 'node:path';
import { spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import { chromium, devices, type Browser, type BrowserContext } from 'playwright';
import type { AppConfig } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { randomDelay } from '../utils/delay.js';
import {
  applyAntiDetection,
  getChromiumArgs,
  pickUserAgent,
  randomViewport,
} from './antiDetection.js';
import type { BrowserLaunchOptions } from '../types/index.js';

export interface LaunchedBrowser {
  browser: Browser | null;
  context: BrowserContext;
  userAgent: string;
  close: () => Promise<void>;
}

export function getNaukriChromeProfileDir(config: AppConfig): string {
  return path.join(config.sessionDir, 'naukri-chrome-profile');
}

/** Playwright's "browser binary not installed" failure, for either channel. */
export function isMissingBrowserError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /executable doesn.?t exist|please run the following command to download|channel .* is not installed/i.test(
    msg,
  );
}

/** Profile already held by Login Naukri / a previous fetch Chrome. */
export function isProfileInUseError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Opening in existing browser session|profile is already in use|SingletonLock/i.test(msg);
}

/**
 * Kill Chrome/Chromium still holding this user-data-dir and clear singleton locks.
 * Needed when Login Naukri left a window open and fetch cannot attach.
 */
export function releaseChromeUserDataDir(profileDir: string): void {
  const marker = `user-data-dir=${profileDir}`;
  try {
    if (process.platform === 'win32') {
      spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
    } else {
      spawnSync('pkill', ['-f', marker], { stdio: 'ignore' });
    }
  } catch {
    // ignore
  }

  spawnSync(process.platform === 'win32' ? 'timeout' : 'sleep', process.platform === 'win32' ? ['/t', '1', '/nobreak'] : ['1'], {
    stdio: 'ignore',
    windowsHide: true,
  });

  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.removeSync(path.join(profileDir, name));
    } catch {
      // ignore
    }
  }
}

export function missingBrowserMessage(detail: string): string {
  return (
    'Could not launch a browser for Naukri.\n' +
    'Google Chrome was not found and this build has no bundled Chromium.\n' +
    'Install Google Chrome (https://www.google.com/chrome/), then retry.\n' +
    `(${detail})`
  );
}

async function applyContextHardening(
  context: BrowserContext,
  config: AppConfig,
): Promise<void> {
  await context.addInitScript(() => {
    const cores = [2, 4, 6, 8][Math.floor(Math.random() * 4)]!;
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => cores });

    const memory = [2, 4, 8][Math.floor(Math.random() * 3)]!;
    Object.defineProperty(navigator, 'deviceMemory', { get: () => memory });

    Object.defineProperty(screen, 'colorDepth', { get: () => 24 });
    Object.defineProperty(screen, 'pixelDepth', { get: () => 24 });

    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (type?: string, quality?: number) {
      const ctx = this.getContext('2d');
      if (ctx && this.width > 0 && this.height > 0) {
        try {
          const imageData = ctx.getImageData(0, 0, this.width, this.height);
          for (let i = 0; i < imageData.data.length; i += 100) {
            imageData.data[i] = Math.min(255, (imageData.data[i] ?? 0) + Math.floor(Math.random() * 2));
          }
          ctx.putImageData(imageData, 0, 0);
        } catch {
          // cross-origin canvas
        }
      }
      return originalToDataURL.call(this, type, quality);
    };

    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (parameter: number) {
      if (parameter === 37445) return 'Intel Inc.';
      if (parameter === 37446) return 'Intel Iris OpenGL Engine';
      return getParameter.call(this, parameter);
    };

    if (typeof WebGL2RenderingContext !== 'undefined') {
      const getParameter2 = WebGL2RenderingContext.prototype.getParameter;
      WebGL2RenderingContext.prototype.getParameter = function (parameter: number) {
        if (parameter === 37445) return 'Intel Inc.';
        if (parameter === 37446) return 'Intel Iris OpenGL Engine';
        return getParameter2.call(this, parameter);
      };
    }

    Object.defineProperty(navigator, 'plugins', {
      get: () =>
        Object.assign(
          [
            { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
            { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '' },
            { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' },
          ],
          { length: 3 },
        ),
    });

    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-IN', 'en-GB', 'en'],
    });

    Object.defineProperty(navigator, 'connection', {
      get: () => ({
        effectiveType: '4g',
        rtt: 50 + Math.floor(Math.random() * 50),
        downlink: 5 + Math.random() * 5,
        saveData: false,
      }),
    });
  });

  await applyAntiDetection(context);

  if (config.enableNetworkLogging) {
    context.on('request', (req) => {
      logger.debug('Network request', { method: req.method(), url: req.url() });
    });
    context.on('response', (res) => {
      logger.debug('Network response', { status: res.status(), url: res.url() });
    });
  }

  await randomDelay(200, 600);
}

async function launchPersistentChrome(
  config: AppConfig,
  launchArgs: string[],
  proxyServer: string | undefined,
  userAgent: string,
  viewport: { width: number; height: number },
  mobileEmulation: boolean,
): Promise<LaunchedBrowser> {
  const profileDir = getNaukriChromeProfileDir(config);
  await fs.ensureDir(profileDir);

  logger.info('Launching persistent Chrome profile for Naukri', { profileDir });

  const screenWidth = viewport.width + Math.floor(Math.random() * 4) * 10;
  const screenHeight = viewport.height + Math.floor(Math.random() * 4) * 10;

  const downloadsPath = config.localSaveDir || path.join(config.sessionDir, 'downloads');
  await fs.ensureDir(downloadsPath);

  const contextOptions: Parameters<typeof chromium.launchPersistentContext>[1] = {
    headless: false,
    channel: 'chrome',
    args: launchArgs,
    proxy: proxyServer ? { server: proxyServer } : undefined,
    userAgent: mobileEmulation ? devices['iPhone 13'].userAgent : userAgent,
    viewport: mobileEmulation ? devices['iPhone 13'].viewport : viewport,
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    ignoreHTTPSErrors: true,
    acceptDownloads: true,
    // Force Chrome to land CVs here — otherwise persistent Chrome dumps into ~/Downloads
    // while Playwright misses the event and retries Download CV (4× duplicates).
    downloadsPath,
    isMobile: mobileEmulation,
    hasTouch: mobileEmulation,
    colorScheme: 'light',
    screen: { width: screenWidth, height: screenHeight },
  };

  const launchOnce = async (
    options: Parameters<typeof chromium.launchPersistentContext>[1],
  ): Promise<BrowserContext> => chromium.launchPersistentContext(profileDir, options);

  let context: BrowserContext;
  try {
    context = await launchOnce(contextOptions);
    logger.info('Using installed Google Chrome (persistent profile)');
  } catch (err) {
    if (isProfileInUseError(err)) {
      logger.warn('Naukri Chrome profile locked — closing leftover Chrome and retrying', {
        profileDir,
      });
      console.log(
        '\n⚠ Closing leftover Naukri Chrome (usually from Login Naukri) so fetch can attach…\n',
      );
      releaseChromeUserDataDir(profileDir);
      try {
        context = await launchOnce(contextOptions);
        logger.info('Using installed Google Chrome (persistent profile) after unlock');
      } catch (retryErr) {
        throw new Error(
          'Naukri Chrome profile is still locked.\n' +
            'Quit every Chrome window titled with Naukri / opened by the Fetch Agent,\n' +
            `then retry. Profile: ${profileDir}\n` +
            `(${retryErr instanceof Error ? retryErr.message : String(retryErr)})`,
        );
      }
    } else if (isMissingBrowserError(err)) {
      logger.warn('Chrome channel unavailable, using bundled Chromium', {
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        context = await launchOnce({ ...contextOptions, channel: undefined });
      } catch (fallbackErr) {
        throw new Error(
          missingBrowserMessage(
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          ),
        );
      }
    } else {
      throw err;
    }
  }

  await applyContextHardening(context, config);

  const close = async (): Promise<void> => {
    await context.close();
  };

  return { browser: null, context, userAgent, close };
}

export async function launchBrowser(
  config: AppConfig,
  options: BrowserLaunchOptions & {
    storageStatePath?: string;
  } = {},
): Promise<LaunchedBrowser> {
  const mobileEmulation = options.mobileEmulation ?? config.mobileEmulation;
  const proxyServer = options.proxyServer ?? config.proxyServer;
  const userAgent = pickUserAgent();
  const viewport = randomViewport();

  logger.info('Launching Chrome (persistent profile)', {
    mobileEmulation,
    proxy: !!proxyServer,
    manualDownloadSave: config.manualDownloadSave,
    manualResdexLogin: config.manualResdexLogin,
    acceptDownloads: true,
    localSaveDir: config.localSaveDir,
  });

  const launchArgs = [...getChromiumArgs(), '--disable-features=DownloadBubble,DownloadBubbleV2'];

  // Always use installed Google Chrome + persistent profile for Naukri.
  // Ephemeral Chromium windows trigger “Naukri Launcher” and --no-sandbox banners.
  return launchPersistentChrome(
    config,
    launchArgs,
    proxyServer,
    userAgent,
    viewport,
    mobileEmulation,
  );
}

export async function createPage(
  context: BrowserContext,
): Promise<import('playwright').Page> {
  const pages = context.pages().filter((p) => !p.isClosed());
  // Prefer an existing Resdex/Naukri tab (newest first) so we stay in one window.
  const naukriTabs = pages.filter((p) => /naukri\.com/i.test(p.url()));
  const page =
    [...naukriTabs].reverse()[0] ??
    pages[0] ??
    (await context.newPage());

  // One automation tab only — close blanks / stray login tabs in this window.
  for (const extra of context.pages()) {
    if (extra === page || extra.isClosed()) continue;
    const url = extra.url();
    if (!url || url === 'about:blank' || /recruit\/login/i.test(url)) {
      await extra.close().catch(() => undefined);
    }
  }
  await applyAntiDetection(context, page);
  await randomDelay(150, 400);
  return page;
}

/** Close every tab except `keep` so profile hops stay in the same window/tab. */
export async function closeExtraPages(
  context: BrowserContext,
  keep: import('playwright').Page,
): Promise<void> {
  for (const extra of context.pages()) {
    if (extra !== keep) {
      await extra.close().catch(() => undefined);
    }
  }
}
