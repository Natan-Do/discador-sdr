import { cpSync } from 'node:fs';
cpSync('server/db/sql', 'dist/server/db/sql', { recursive: true });
