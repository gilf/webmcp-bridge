import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const siteDir = path.join(rootDir, '_site');
const docsDir = path.join(rootDir, 'docs');
const distDir = path.join(rootDir, 'dist');
const imagesDir = path.join(rootDir, 'images');

if (!fs.existsSync(distDir)) {
  throw new Error('dist/ not found. Run "pnpm run build" first.');
}

fs.rmSync(siteDir, { recursive: true, force: true });
fs.mkdirSync(siteDir, { recursive: true });

fs.cpSync(docsDir, siteDir, { recursive: true });
fs.cpSync(distDir, path.join(siteDir, 'dist'), { recursive: true });

if (fs.existsSync(imagesDir)) {
  fs.cpSync(imagesDir, path.join(siteDir, 'images'), { recursive: true });
}

fs.writeFileSync(path.join(siteDir, '.nojekyll'), '');
console.log(`Built GitHub Pages site at ${siteDir}`);
