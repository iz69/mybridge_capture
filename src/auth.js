import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { launchConfiguredBrowser, loadConfig } from './browser.js';

const config = loadConfig();
const { context, page } = await launchConfiguredBrowser(config);

await page.goto(config.startUrl, { waitUntil: 'domcontentloaded' });

const rl = readline.createInterface({ input, output });
await rl.question('myBridge にログインできたら Enter を押してください...');
rl.close();

await context.close();
console.log(`ログイン状態を保存しました: ${config.userDataDir}`);
