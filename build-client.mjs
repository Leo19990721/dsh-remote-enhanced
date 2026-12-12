import { readFile, writeFile } from 'node:fs/promises';
const path = new URL('./native-client.js', import.meta.url);
let source = await readFile(new URL('./native-client.template.js', import.meta.url), 'utf8');
for (const [marker, filename] of [['/* STREAMS */', 'client-streams.js'], ['/* CARRIER */', 'client-carrier.js'], ['/* MODELS */', 'client-models.js'], ['/* QUOTA */', 'client-quota.js'], ['/* RESIDENCY */', 'client-residency.js'], ['/* SESSION_ORDER */', 'client-session-order.js'], ['/* BROWSER */', 'client-browser.js'], ['/* RESOURCE_MENUS */', 'client-resource-menus.js'], ['/* RESOURCES */', 'client-resources.js']]) {
  if (!source.includes(marker)) throw new Error(`Client marker missing: ${marker}`);
  const module = (await readFile(new URL('./' + filename, import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, '').replaceAll('export class ', 'class ').replaceAll('export async function ', 'async function ').replaceAll('export function ', 'function ');
  source = source.replace(marker, module);
}
const dictionaries = {};
for (const language of ['zh', 'en']) dictionaries[language] = JSON.parse(await readFile(new URL(`./locale/${language}.json`, import.meta.url), 'utf8')).ui;
if (!source.includes('/* DICTIONARIES */ {}')) throw new Error('Client dictionaries marker missing');
await writeFile(path, source.replace('/* DICTIONARIES */ {}', JSON.stringify(dictionaries)).replace(/[ \t]+$/gm, ''));
const hostPath = new URL('./native-host.js', import.meta.url);
const host = await readFile(hostPath, 'utf8');
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const marker = /^export const RUNTIME_VERSION = '[^'\r\n]+';$/m;
if (!marker.test(host) || typeof manifest.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(manifest.version)) throw new Error('Invalid Host version stamp or package version');
const stamped = host.replace(marker, `export const RUNTIME_VERSION = '${manifest.version}';`);
if (stamped !== host) await writeFile(hostPath, stamped);
console.log('Built native independent-Session carrier and stamped the Host entry.');
