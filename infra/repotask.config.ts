import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from '@qihaodev/repotask';

const python = resolve(import.meta.dirname, '.venv/bin/python3');

export default defineConfig({
  tasks: {
    pytest: { executable: existsSync(python) ? python : 'python3', args: ['-m', 'pytest', '-q'] },
  },
});
