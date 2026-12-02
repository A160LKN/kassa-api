import { readFileSync } from 'node:fs';

// Единственный источник версии — package.json. Путь одинаков для src/lib/*.ts (разработка, тесты)
// и dist/lib/*.js (сборка, Docker-образ): package.json лежит двумя уровнями выше
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export const APP_VERSION = pkg.version;
