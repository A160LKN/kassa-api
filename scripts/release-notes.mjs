#!/usr/bin/env node
// Текст релиза GitHub из CHANGELOG.md: раздел указанной версии (по умолчанию — версия из package.json)
// без заголовка версии. Используется в .github/workflows/release.yml, можно запустить локально:
//   node scripts/release-notes.mjs [версия]
// Завершается с ошибкой, если раздела нет или он пуст — релиз без описания не создаётся.
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const version = process.argv[2] ?? JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
const lines = readFileSync(new URL('CHANGELOG.md', root), 'utf8').split('\n');

const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const start = lines.findIndex((line) => new RegExp(`^## \\[${escaped}\\]`).test(line));
if (start === -1) {
  console.error(`В CHANGELOG.md нет раздела «## [${version}]»`);
  process.exit(1);
}
const rest = lines.slice(start + 1);
// Раздел заканчивается на следующей версии или на ссылках сравнения версий внизу файла
const end = rest.findIndex((line) => /^## /.test(line) || /^\[[^\]]+\]: /.test(line));
const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
if (body === '') {
  console.error(`Раздел ${version} в CHANGELOG.md пуст`);
  process.exit(1);
}
process.stdout.write(`${body}\n`);
