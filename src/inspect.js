import path from 'node:path';
import { launchConfiguredBrowser, loadConfig } from './browser.js';
import { ensureDir, writeJson } from './files.js';

const config = loadConfig();
const outDir = path.resolve('output', 'inspect');
ensureDir(outDir);

const { context, page } = await launchConfiguredBrowser(config);
await page.goto(config.startUrl, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);

await page.screenshot({ path: path.join(outDir, 'page.png'), fullPage: true });

const images = await collectImageCandidates(page, config);
writeJson(path.join(outDir, 'images.json'), images);

console.log(`スクリーンショット: ${path.join(outDir, 'page.png')}`);
console.log(`画像候補: ${path.join(outDir, 'images.json')}`);

await context.close();

async function collectImageCandidates(page, config) {
  return page.evaluate(({ imageMinWidth, imageMinHeight }) => {
    return Array.from(document.images)
      .map((img, index) => {
        const rect = img.getBoundingClientRect();
        return {
          index,
          src: img.currentSrc || img.src,
          alt: img.alt || '',
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          visible: rect.width >= imageMinWidth && rect.height >= imageMinHeight
        };
      })
      .sort((a, b) => (b.width * b.height) - (a.width * a.height));
  }, config);
}
