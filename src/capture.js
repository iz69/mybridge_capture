import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from './args.js';
import { launchConfiguredBrowser, loadConfig } from './browser.js';
import { readContactsFromCsv } from './csv.js';
import { ensureDir, safeFileBase, writeJson } from './files.js';

const args = parseArgs(process.argv.slice(2));
if (!args.csv) {
  console.error('Usage: npm.cmd run capture -- --csv export.csv [--out output] [--start 101] [--offset 100] [--resume] [--retry-failed] [--only 123,130-135] [--limit 100] [--delay 3000]');
  process.exit(1);
}

const config = loadConfig();
const outDir = path.resolve(args.out || 'output');
const csvPath = path.resolve(args.csv);
if (!fs.existsSync(csvPath)) {
  console.error(`CSV ファイルが見つかりません: ${csvPath}`);
  const candidates = findCsvCandidates();
  if (candidates.length > 0) {
    console.error('近くで見つかった CSV:');
    for (const candidate of candidates) {
      console.error(`  ${candidate}`);
    }
  } else {
    console.error('mybridge_capture 配下には CSV が見つかりませんでした。エクスポートした CSV を data フォルダなどに置いてください。');
  }
  process.exit(1);
}

const contacts = readContactsFromCsv(csvPath);
ensureDir(outDir);

const statusPath = path.join(outDir, 'status.json');
const status = readStatus(statusPath);
const targetIndices = resolveTargetIndices(args, contacts, outDir, status);
const batchTotal = targetIndices.length;
const startIndex = targetIndices[0] ?? contacts.length;
const endIndex = (targetIndices[targetIndices.length - 1] ?? contacts.length - 1) + 1;
const delay = Number(args.delay || 1500);
const skipExisting = Boolean(args.resume || args['skip-existing']);
const results = [];

if (batchTotal <= 0) {
  console.log(`No contacts to process. total=${contacts.length}`);
  process.exit(0);
}

console.log(`Batch: ${makeBatchLabel(targetIndices)} / ${contacts.length}`);

const { context, page } = await launchConfiguredBrowser(config);
await page.goto(config.startUrl, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);
await assertMaybeLoggedIn(page, config);

for (let position = 0; position < targetIndices.length; position += 1) {
  const index = targetIndices[position];
  const contact = contacts[index];
  const base = safeFileBase(contact, index);
  const fileStem = path.join(outDir, base);
  const filePath = `${fileStem}.png`;

  console.log(`[${index + 1}/${contacts.length}] ${contact.name || '(no name)'} ${contact.company || ''}`);

  const existingFile = findExistingImageFile(fileStem);
  if (skipExisting && existingFile) {
    console.log('  skipped: already exists');
    const result = {
      ok: true,
      skipped: true,
      index: index + 1,
      lineNumber: contact.lineNumber,
      name: contact.name,
      company: contact.company,
      file: existingFile
    };
    results.push(result);
    recordStatus(statusPath, status, result, csvPath, contacts.length);
    continue;
  }

  try {
    const match = await searchAndOpenBestResult(page, config, contact);
    await page.waitForTimeout(Number(config.waitAfterOpenMs || 1800));

    const captured = await captureBestCardImage(page, config, fileStem);
    const result = {
      ok: true,
      index: index + 1,
      lineNumber: contact.lineNumber,
      name: contact.name,
      company: contact.company,
      file: captured.file || filePath,
      files: captured.files || [captured.file || filePath],
      match,
      mode: captured.mode,
      box: captured.box
    };
    results.push(result);
    recordStatus(statusPath, status, result, csvPath, contacts.length);
  } catch (error) {
    const fallbackPath = path.join(outDir, `${base}_error.png`);
    await page.screenshot({ path: fallbackPath, fullPage: true });
    const result = {
      ok: false,
      index: index + 1,
      lineNumber: contact.lineNumber,
      name: contact.name,
      company: contact.company,
      file: fallbackPath,
      error: error.message
    };
    results.push(result);
    recordStatus(statusPath, status, result, csvPath, contacts.length);
    console.error(`  failed: ${error.message}`);
  } finally {
    await closeDetailView(page, config);
  }

  if (delay > 0 && position + 1 < targetIndices.length) {
    await page.waitForTimeout(delay);
  }
}

const resultFile = path.join(outDir, `results_${makeResultLabel(args, targetIndices)}.json`);
writeJson(resultFile, results);
writeJson(path.join(outDir, 'results.json'), results);
await context.close();

const okCount = results.filter((result) => result.ok && !result.skipped).length;
const skippedCount = results.filter((result) => result.skipped).length;
console.log(`完了: ${okCount}/${results.length} 件`);
console.log(`結果: ${path.join(outDir, 'results.json')}`);

console.log(`Done: ${okCount}/${results.length} captured, ${skippedCount} skipped`);
console.log(`Result: ${resultFile}`);

function resolveTargetIndices(args, contacts, outDir, status) {
  const limit = args.limit ? parsePositiveInt(args.limit, contacts.length) : null;

  if (args['retry-failed']) {
    const failed = Object.values(status.items || {})
      .filter((item) => item && item.ok === false && Number.isInteger(item.index))
      .map((item) => item.index - 1)
      .filter((index) => index >= 0 && index < contacts.length)
      .sort((a, b) => a - b);
    return limit === null ? failed : failed.slice(0, limit);
  }

  if (args.only) {
    const indices = parseIndexList(args.only, contacts.length);
    return limit === null ? indices : indices.slice(0, limit);
  }

  const startIndex = resolveStartIndex(args, contacts, outDir);
  const requestedLimit = limit === null ? contacts.length - startIndex : limit;
  const endIndex = Math.min(startIndex + requestedLimit, contacts.length);
  return range(startIndex, endIndex);
}

function resolveStartIndex(args, contacts, outDir) {
  if (args.resume) {
    const missingIndex = contacts.findIndex((contact, index) => {
      const fileStem = path.join(outDir, safeFileBase(contact, index));
      return !findExistingImageFile(fileStem);
    });
    return missingIndex === -1 ? contacts.length : missingIndex;
  }

  if (args.start) {
    return clamp(parsePositiveInt(args.start, 1) - 1, 0, contacts.length);
  }

  if (args.offset) {
    return clamp(parsePositiveInt(args.offset, 0), 0, contacts.length);
  }

  return 0;
}

function parseIndexList(value, total) {
  const indices = new Set();
  for (const part of String(value).split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }

    const rangeMatch = trimmed.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = clamp(parsePositiveInt(rangeMatch[1], 1), 1, total);
      const end = clamp(parsePositiveInt(rangeMatch[2], start), 1, total);
      for (let index = Math.min(start, end); index <= Math.max(start, end); index += 1) {
        indices.add(index - 1);
      }
      continue;
    }

    const index = parsePositiveInt(trimmed, 0);
    if (index >= 1 && index <= total) {
      indices.add(index - 1);
    }
  }

  return Array.from(indices).sort((a, b) => a - b);
}

function range(startIndex, endIndex) {
  const values = [];
  for (let index = startIndex; index < endIndex; index += 1) {
    values.push(index);
  }
  return values;
}

function readStatus(statusPath) {
  if (!fs.existsSync(statusPath)) {
    return { version: 1, items: {} };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    return {
      version: 1,
      ...parsed,
      items: parsed.items || {}
    };
  } catch {
    return { version: 1, items: {} };
  }
}

function recordStatus(statusPath, status, result, csvPath, total) {
  const key = padNumber(result.index);
  const previous = status.items[key] || {};
  const now = new Date().toISOString();

  status.csvPath = csvPath;
  status.total = total;
  status.updatedAt = now;
  status.items[key] = {
    ...previous,
    ...result,
    attempts: Number(previous.attempts || 0) + (result.skipped ? 0 : 1),
    lastRunAt: now
  };

  writeJson(statusPath, status);
  writeFailureList(path.join(path.dirname(statusPath), 'failures.json'), status);
}

function writeFailureList(filePath, status) {
  const failures = Object.values(status.items || {})
    .filter((item) => item && item.ok === false)
    .sort((a, b) => a.index - b.index);
  writeJson(filePath, failures);
}

function makeBatchLabel(indices) {
  if (indices.length === 0) {
    return 'empty';
  }
  if (indices.length === 1) {
    return String(indices[0] + 1);
  }
  return `${indices[0] + 1}-${indices[indices.length - 1] + 1}`;
}

function makeResultLabel(args, indices) {
  const suffix = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  if (args['retry-failed']) {
    return `retry_failed_${suffix}`;
  }
  if (args.only) {
    return `only_${suffix}`;
  }
  return `${padNumber(indices[0] + 1)}-${padNumber(indices[indices.length - 1] + 1)}`;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function padNumber(value) {
  return String(value).padStart(4, '0');
}

function findExistingImageFile(fileStem) {
  for (const ext of ['.jpg', '.jpeg', '.png']) {
    const candidate = `${fileStem}${ext}`;
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findCsvCandidates() {
  const roots = [process.cwd(), path.resolve('data')];
  const found = new Set();

  for (const root of roots) {
    if (!fs.existsSync(root)) {
      continue;
    }

    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.csv')) {
        found.add(path.join(root, entry.name));
      }
    }
  }

  return Array.from(found);
}

async function assertMaybeLoggedIn(page, config) {
  const searchBox = await findFirstVisible(page, config.searchSelectors, 500);
  if (searchBox) {
    return;
  }

  const looksLoggedOut = await page.evaluate(() => {
    const text = document.body?.innerText || '';
    return text.includes('ログイン') && text.includes('新規登録');
  }).catch(() => false);

  if (looksLoggedOut) {
    throw new Error('myBridge is not logged in. Run `npm.cmd run auth` and log in with the browser opened by this tool.');
  }
}

async function searchAndOpenBestResult(page, config, contact) {
  const queryLimit = Number(config.searchQueryLimit || 6);
  const queries = buildSearchQueries(contact).slice(0, Math.max(1, queryLimit));
  const errors = [];

  for (const query of queries) {
    try {
      await searchContact(page, config, query);
      const match = await openBestSearchResult(page, config, contact);
      return {
        ...match,
        query
      };
    } catch (error) {
      errors.push(`${query}: ${error.message}`);
    }
  }

  throw new Error(`No matching search result row found with ${queries.length} queries. ${errors.join(' | ')}`);
}

function buildSearchQueries(contact) {
  const companyVariants = expandUnknownCharVariants(contact.company);
  const nameVariants = expandUnknownCharVariants(contact.name);
  const company = companyVariants[0] || '';
  const name = nameVariants[0] || '';
  const companyPrefix = normalizeSearchQuery(String(contact.company || '').split(/[?？]/)[0]);
  const companyTokens = splitUnknownCharTokens(contact.company);
  const queries = [
    company,
    companyPrefix,
    ...nameVariants,
    ...companyTokens,
    ...companyVariants.slice(1),
    [name, company].filter(Boolean).join(' ')
  ]
    .map((query) => normalizeSearchQuery(query))
    .filter(Boolean);

  return Array.from(new Set(queries));
}

function expandUnknownCharVariants(value) {
  const raw = String(value || '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    return [];
  }

  const normalized = raw.normalize('NFKC');
  const sources = Array.from(new Set([raw, normalized]));
  const variants = [];

  for (const source of sources) {
    variants.push(source);
    if (/[?？]/.test(source)) {
      variants.push(source.replace(/[?？]/g, '\uFF65'));
      variants.push(source.replace(/[?？]/g, '\u30FB'));
      variants.push(source.replace(/[?？]/g, '\u00B7'));
      variants.push(source.replace(/[?？]/g, ''));
    }
  }

  return Array.from(new Set(variants.map((query) => query.replace(/\s+/g, ' ').trim()).filter(Boolean)));
}

function splitUnknownCharTokens(value) {
  return String(value || '')
    .normalize('NFKC')
    .split(/[?？\uFF65\u30FB\u00B7\s]+/)
    .map((token) => normalizeSearchQuery(token)
      .replace(/株式会社|有限会社|合同会社|合資会社|合名会社|inc|ltd|co/gi, ''))
    .filter((token) => token.length >= 2);
}

function normalizeSearchQuery(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchContact(page, config, query) {
  await closeDetailView(page, config);
  if (!query) {
    throw new Error('検索クエリを作れませんでした');
  }

  const searchBox = await findFirstVisible(page, config.searchSelectors);
  if (!searchBox) {
    throw new Error('検索欄が見つかりませんでした。config.json の searchSelectors を調整してください');
  }

  await searchBox.click({ timeout: 5000 });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.type(query);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(Number(config.waitAfterSearchMs || 2500));
}

async function closeDetailView(page, config) {
  const hasModal = await page.locator('.ReactModal__Overlay--after-open, [class*="ReactModal__Overlay"]').first()
    .isVisible({ timeout: 300 })
    .catch(() => false);
  if (!hasModal) {
    return;
  }

  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(700);

  const stillHasModal = await page.locator('.ReactModal__Overlay--after-open, [class*="ReactModal__Overlay"]').first()
    .isVisible({ timeout: 300 })
    .catch(() => false);
  if (!stillHasModal) {
    return;
  }

  await page.goto(config.startUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
}

async function findFirstVisible(page, selectors, timeout = 1500) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    try {
      if (await locator.isVisible({ timeout })) {
        return locator;
      }
    } catch {
      // Try the next selector.
    }
  }
  return null;
}

async function openBestSearchResult(page, config, contact) {
  await resetSearchResultsScroll(page);
  await page.waitForTimeout(500);

  const attempts = Number(config.resultScrollAttempts || 80);
  const scrollPixels = Number(config.resultScrollPixels || 720);
  let bestSeen = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await markBestResultCandidate(page, contact);
    if (attempt === 0 && result.visibleRowCount === 0) {
      throw new Error('search returned no visible result rows');
    }
    if (attempt === 0 && result.zeroResults) {
      throw new Error('search returned zero results');
    }
    if (result.best && (!bestSeen || result.best.score > bestSeen.score)) {
      bestSeen = result.best;
    }

    if (result.best && result.best.accepted) {
      const locator = page.locator(`[data-mybridge-capture-result="${result.best.id}"]`).first();
      await locator.click({
        timeout: 5000,
        position: {
          x: Math.max(8, result.best.clickX),
          y: Math.max(8, result.best.clickY)
        }
      });
      return {
        score: result.best.score,
        nameScore: result.best.nameScore,
        companyScore: result.best.companyScore,
        text: result.best.text.slice(0, 180),
        scrollAttempt: attempt + 1
      };
    }

    const scrolled = await scrollSearchResults(page, scrollPixels);
    if (!scrolled.moved) {
      await page.mouse.wheel(0, scrollPixels);
    }
    await page.waitForTimeout(700);
  }

  const detail = bestSeen
    ? `best score=${bestSeen.score}, text=${bestSeen.text.slice(0, 120)}`
    : 'no result candidate';
  throw new Error(`No matching search result row found: ${detail}`);
}

async function resetSearchResultsScroll(page) {
  await page.evaluate(() => {
    function findSearchResultsScroller() {
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
      const candidates = Array.from(document.querySelectorAll('body, body *'))
        .map((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          const scrollable = element.scrollHeight > element.clientHeight + 40
            && ['auto', 'scroll', 'overlay'].includes(style.overflowY);
          if (!scrollable || rect.width < 300 || rect.height < 180 || rect.bottom < 120 || rect.top > viewportHeight - 80) {
            return null;
          }

          const text = (element.innerText || '').slice(0, 1200);
          const score = (rect.width * rect.height)
            + (text.includes('検索結果') ? 1000000 : 0)
            + (text.includes('個人名刺帳') ? 300000 : 0);
          return { element, score, top: rect.top };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score || a.top - b.top);

      return candidates[0]?.element || null;
    }

    const container = findSearchResultsScroller();
    if (container) {
      container.scrollTop = 0;
      return;
    }
    document.scrollingElement.scrollTop = 0;
  }).catch(() => {});
}

async function scrollSearchResults(page, pixels) {
  return page.evaluate((scrollPixels) => {
    function findSearchResultsScroller() {
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
      const candidates = Array.from(document.querySelectorAll('body, body *'))
        .map((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          const scrollable = element.scrollHeight > element.clientHeight + 40
            && ['auto', 'scroll', 'overlay'].includes(style.overflowY);
          if (!scrollable || rect.width < 300 || rect.height < 180 || rect.bottom < 120 || rect.top > viewportHeight - 80) {
            return null;
          }

          const text = (element.innerText || '').slice(0, 1200);
          const score = (rect.width * rect.height)
            + (text.includes('検索結果') ? 1000000 : 0)
            + (text.includes('個人名刺帳') ? 300000 : 0);
          return { element, score, top: rect.top };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score || a.top - b.top);

      return candidates[0]?.element || null;
    }

    const container = findSearchResultsScroller();
    const target = container || document.scrollingElement;
    const before = target.scrollTop;
    target.scrollTop = Math.min(target.scrollTop + scrollPixels, target.scrollHeight - target.clientHeight);
    return {
      moved: target.scrollTop !== before,
      before,
      after: target.scrollTop,
      max: target.scrollHeight - target.clientHeight,
      tag: target.tagName,
      className: target.className || ''
    };
  }, pixels).catch(() => ({ moved: false }));
}

async function markBestResultCandidate(page, contact) {
  return page.evaluate((target) => {
    const name = normalize(target.name);
    const company = normalize(target.company);
    const nameTokens = tokenizeName(target.name).map(normalize).filter(Boolean);
    const companyLoose = stripCompanyWords(company);
    const companyTokens = tokenizeCompany(target.company).map((token) => stripCompanyWords(normalize(token))).filter((token) => token.length >= 2);
    const selectors = [
      'li',
      'tr',
      'article',
      '[role="row"]',
      '[role="button"]',
      'a',
      'div'
    ];

    document.querySelectorAll('[data-mybridge-capture-result]').forEach((element) => {
      element.removeAttribute('data-mybridge-capture-result');
    });

    const elements = Array.from(document.querySelectorAll(selectors.join(',')));
    const candidates = elements
      .map((element, index) => scoreElement(element, index))
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);

    const best = candidates[0] || null;
    if (best) {
      best.element.setAttribute('data-mybridge-capture-result', best.id);
    }

    return {
      zeroResults: detectZeroResults(),
      visibleRowCount: countVisibleResultRows(),
      best: best ? publicCandidate(best) : null,
      top: candidates.slice(0, 8).map(publicCandidate)
    };

    function detectZeroResults() {
      const bodyText = document.body?.innerText || '';
      if (candidates.length > 0) {
        return false;
      }
      if (/個人名刺帳\s*\(0\)/.test(bodyText)) {
        return true;
      }
      if (/検索結果/.test(bodyText) && /\(0\)/.test(bodyText) && candidates.length === 0) {
        return true;
      }
      return false;
    }

    function countVisibleResultRows() {
      return Array.from(document.querySelectorAll('li, tr, article, [role="row"], [role="button"], a, div'))
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          if (
            rect.width < 180
            || rect.height < 34
            || rect.height > 220
            || rect.bottom < 70
            || rect.top > window.innerHeight - 20
            || style.display === 'none'
            || style.visibility === 'hidden'
          ) {
            return false;
          }

          const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 500 || text.includes('検索結果')) {
            return false;
          }

          return Array.from(element.querySelectorAll('img')).some((img) => {
            const imgRect = img.getBoundingClientRect();
            return imgRect.width >= 35 && imgRect.height >= 20;
          });
        }).length;
    }

    function scoreElement(element, index) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      if (
        rect.width < 180
        || rect.height < 34
        || rect.height > 220
        || rect.bottom < 70
        || rect.top > window.innerHeight - 20
        || style.display === 'none'
        || style.visibility === 'hidden'
      ) {
        return null;
      }

      const rawText = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
      if (!rawText || rawText.length > 500) {
        return null;
      }
      if (rawText.includes('検索結果')) {
        return null;
      }

      const text = normalize(rawText);
      const nameScore = scoreName(text);
      const companyScore = scoreCompany(text);
      const hasImage = Array.from(element.querySelectorAll('img')).some((img) => {
        const imgRect = img.getBoundingClientRect();
        return imgRect.width >= 35 && imgRect.height >= 20;
      });
      const rowShapeScore = rect.height >= 48 && rect.height <= 150 ? 18 : 0;
      const imageScore = hasImage ? 24 : 0;
      const clickableScore = element.closest('a,button,[role="button"]') ? 8 : 0;
      const sizePenalty = Math.max(0, Math.round((rawText.length - 180) / 18));
      const score = nameScore + companyScore + imageScore + rowShapeScore + clickableScore - sizePenalty;
      const accepted = isAccepted(nameScore, companyScore, score, hasImage);

      if (score <= 0) {
        return null;
      }

      const image = Array.from(element.querySelectorAll('img'))
        .map((img) => img.getBoundingClientRect())
        .filter((imgRect) => imgRect.width >= 35 && imgRect.height >= 20)
        .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];

      const clickX = image
        ? Math.round((image.left - rect.left) + Math.min(image.width - 4, Math.max(4, image.width / 2)))
        : Math.round(Math.min(rect.width - 8, Math.max(8, rect.width * 0.18)));
      const clickY = image
        ? Math.round((image.top - rect.top) + Math.min(image.height - 4, Math.max(4, image.height / 2)))
        : Math.round(rect.height / 2);

      return {
        id: `candidate-${Date.now()}-${index}`,
        element,
        text: rawText,
        score,
        nameScore,
        companyScore,
        accepted,
        clickX,
        clickY,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        top: Math.round(rect.top)
      };
    }

    function scoreName(text) {
      if (!name) {
        return 0;
      }
      if (text.includes(name)) {
        return 140;
      }
      if (nameTokens.length >= 2 && nameTokens.every((token) => text.includes(token))) {
        return 115;
      }
      if (nameTokens.length === 1 && text.includes(nameTokens[0])) {
        return 75;
      }
      const partials = nameTokens.filter((token) => token.length >= 2 && text.includes(token)).length;
      return partials * 28;
    }

    function scoreCompany(text) {
      if (!company) {
        return 0;
      }
      if (text.includes(company)) {
        return 120;
      }
      if (companyLoose && companyLoose.length >= 3 && stripCompanyWords(text).includes(companyLoose)) {
        return 90;
      }
      const strippedText = stripCompanyWords(text);
      const tokenMatches = companyTokens.filter((token) => strippedText.includes(token)).length;
      if (tokenMatches >= 2) {
        return 86;
      }
      if (tokenMatches === 1) {
        return 58;
      }
      return company.length >= 4 && text.includes(company.slice(0, Math.min(company.length, 6))) ? 36 : 0;
    }

    function isAccepted(nameScore, companyScore, score, hasImage) {
      if (name && company) {
        if (nameScore >= 140 && hasImage && score >= 170) {
          return true;
        }
        return nameScore >= 115 && companyScore >= 55 && score >= 190;
      }
      if (name) {
        return nameScore >= 115 && score >= 145;
      }
      if (company) {
        return companyScore >= 100 && score >= 130;
      }
      return false;
    }

    function publicCandidate(candidate) {
      const { element, ...rest } = candidate;
      return rest;
    }

    function normalize(value) {
      return String(value || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[ \t\r\n\u3000]/g, '')
        .replace(/[()（）［］\[\]【】「」『』,，.．・･·⋅∙•?？/／\\|｜-]/g, '');
    }

    function tokenizeName(value) {
      return String(value || '')
        .normalize('NFKC')
        .trim()
        .split(/[\s\u3000]+/)
        .filter(Boolean);
    }

    function tokenizeCompany(value) {
      return String(value || '')
        .normalize('NFKC')
        .replace(/株式会社|有限会社|合同会社|合資会社|合名会社|inc|ltd|co/gi, ' ')
        .split(/[\s\u3000?？・･·./／\\|｜\-_]+/)
        .filter(Boolean);
    }

    function stripCompanyWords(value) {
      return normalize(value)
        .replace(/株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|公益社団法人|一般財団法人|公益財団法人|医療法人|社会福祉法人|学校法人|宗教法人|特定非営利活動法人|npo法人|inc|ltd|co/g, '');
    }
  }, {
    name: contact.name,
    company: contact.company
  });
}

function findSearchResultsScroller() {
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const candidates = Array.from(document.querySelectorAll('body, body *'))
    .map((element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      const scrollable = element.scrollHeight > element.clientHeight + 40
        && ['auto', 'scroll', 'overlay'].includes(style.overflowY);
      if (!scrollable || rect.width < 300 || rect.height < 180 || rect.bottom < 120 || rect.top > viewportHeight - 80) {
        return null;
      }

      const text = (element.innerText || '').slice(0, 1200);
      const score = (rect.width * rect.height)
        + (text.includes('検索結果') ? 1000000 : 0)
        + (text.includes('個人名刺帳') ? 300000 : 0);
      return {
        element,
        score,
        top: rect.top
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.top - b.top);

  return candidates[0]?.element || null;
}

async function captureBestCardImage(page, config, fileStem) {
  const screenshotPath = `${fileStem}.png`;
  const candidates = await getVisibleImageCandidates(page, config);
  if (candidates.length > 0) {
    const target = page.locator('img').nth(candidates[0].index);
    await target.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(Number(config.waitAfterImageClickMs || 1200));

    const viewerCandidates = await getVisibleImageCandidates(page, config, {
      modalOnly: true,
      minArea: Math.floor(candidates[0].area * 0.75)
    });
    const selected = selectCardImages(viewerCandidates.length > 0 ? viewerCandidates : candidates).slice(0, 2);

    if (selected.length > 0) {
      const files = [];
      for (let index = 0; index < selected.length; index += 1) {
        const suffix = index === 0 ? '' : index === 1 ? '_back' : `_image${index + 1}`;
        const downloadedPath = config.downloadOriginalImages === false
          ? null
          : await downloadImageFromCandidate(page, selected[index], fileStem, suffix).catch(() => null);
        const outputPath = downloadedPath || `${fileStem}${suffix}.png`;
        if (!downloadedPath) {
          await page.locator('img').nth(selected[index].index).screenshot({ path: outputPath });
        }
        files.push(outputPath);
      }
      return {
        mode: files.some((file) => /\.(jpe?g|png|webp)$/i.test(file) && !file.endsWith('.png'))
          ? selected.length >= 2 ? 'downloadedOriginals' : 'downloadedOriginal'
          : selected.length >= 2 ? 'viewerImages' : 'viewerImage',
        box: selected[0],
        file: files[0],
        files,
        boxes: selected
      };
    }

    await target.screenshot({ path: screenshotPath });
    return { mode: 'image', box: candidates[0], file: screenshotPath, files: [screenshotPath] };
  }

  await page.screenshot({ path: screenshotPath, fullPage: true });
  return { mode: 'fullPage', box: null, file: screenshotPath, files: [screenshotPath] };
}

async function downloadImageFromCandidate(page, candidate, fileStem, suffix) {
  if (!candidate.src || !/^https?:\/\//i.test(candidate.src)) {
    return null;
  }

  const response = await page.context().request.get(candidate.src, {
    timeout: 30000
  });
  if (!response.ok()) {
    return null;
  }

  const contentType = response.headers()['content-type'] || '';
  const ext = imageExtension(contentType, candidate.src);
  const outputPath = `${fileStem}${suffix}${ext}`;
  fs.writeFileSync(outputPath, Buffer.from(await response.body()));
  return outputPath;
}

function imageExtension(contentType, url) {
  if (contentType.includes('png')) {
    return '.png';
  }
  if (contentType.includes('webp')) {
    return '.webp';
  }
  if (contentType.includes('jpeg') || contentType.includes('jpg')) {
    return '.jpg';
  }

  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith('.png')) {
    return '.png';
  }
  if (pathname.endsWith('.webp')) {
    return '.webp';
  }
  return '.jpg';
}

function selectCardImages(candidates) {
  const cardLike = candidates.filter((candidate) => candidate.src.includes('namecards'));
  const source = cardLike.length > 0 ? cardLike : candidates;

  return source
    .filter((candidate) => {
      const ratio = candidate.width / Math.max(1, candidate.height);
      return ratio >= 1.25 && ratio <= 2.3;
    })
    .sort((a, b) => {
      const sourceScore = Number(b.src.includes('namecards')) - Number(a.src.includes('namecards'));
      if (sourceScore !== 0) {
        return sourceScore;
      }
      const areaScore = b.area - a.area;
      if (areaScore !== 0) {
        return areaScore;
      }
      return a.y - b.y || a.x - b.x;
    });
}

async function getVisibleImageCandidates(page, config, options = {}) {
  return page.evaluate(({ imageMinWidth, imageMinHeight, modalOnly, minArea }) => {
    const allImages = Array.from(document.images);
    const overlays = Array.from(document.querySelectorAll('.ReactModal__Overlay--after-open, [class*="ReactModal__Overlay"]'))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      });
    const roots = modalOnly && overlays.length > 0 ? overlays : [document.body];
    const rootImages = Array.from(new Set(roots.flatMap((root) => Array.from(root.querySelectorAll('img')))));

    return rootImages
      .map((img, index) => {
        const rect = img.getBoundingClientRect();
        const style = window.getComputedStyle(img);
        return {
          index: allImages.indexOf(img),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          area: Math.round(rect.width * rect.height),
          src: img.currentSrc || img.src,
          alt: img.alt || '',
          visible: rect.width >= imageMinWidth
            && rect.height >= imageMinHeight
            && rect.width * rect.height >= minArea
            && style.visibility !== 'hidden'
            && style.display !== 'none'
            && rect.bottom > 0
            && rect.right > 0
        };
      })
      .filter((item) => item.visible && item.index >= 0)
      .sort((a, b) => b.area - a.area);
  }, {
    imageMinWidth: Number(config.imageMinWidth || 220),
    imageMinHeight: Number(config.imageMinHeight || 120),
    modalOnly: Boolean(options.modalOnly),
    minArea: Number(options.minArea || 0)
  });
}
