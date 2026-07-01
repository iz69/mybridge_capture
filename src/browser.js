import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const defaultConfig = {
  startUrl: 'https://jp.mybridge.com/',
  userDataDir: '.auth/profile',
  browser: 'edge',
  headless: false,
  chromiumSandbox: true,
  slowMo: 120,
  searchSelectors: [
    'input[type="search"]',
    'input[placeholder*="検索"]',
    'input[aria-label*="検索"]',
    '[contenteditable="true"]'
  ],
  imageMinWidth: 220,
  imageMinHeight: 120,
  searchQueryLimit: 6,
  resultScrollAttempts: 12,
  resultScrollPixels: 720,
  waitAfterSearchMs: 2500,
  waitAfterOpenMs: 1800,
  waitAfterImageClickMs: 1200,
  downloadOriginalImages: true
};

export function loadConfig() {
  const configPath = path.resolve('config.json');
  if (!fs.existsSync(configPath)) {
    return defaultConfig;
  }

  const userConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return { ...defaultConfig, ...userConfig };
}

export async function launchConfiguredBrowser(config) {
  const executablePath = resolveBrowserExecutable(config.browser);
  const userDataDir = path.resolve(config.userDataDir);
  fs.mkdirSync(userDataDir, { recursive: true });

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless: Boolean(config.headless),
    chromiumSandbox: config.chromiumSandbox !== false,
    slowMo: Number(config.slowMo || 0),
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true
  });

  const page = context.pages()[0] || await context.newPage();
  return { context, page };
}

function resolveBrowserExecutable(browser) {
  if (browser && browser !== 'edge') {
    return browser;
  }

  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}
