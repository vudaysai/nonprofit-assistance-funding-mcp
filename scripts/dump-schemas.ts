import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../src/config.js';
import { connectAs } from './mcp-client.js';

/** Writes the live tools/list result to docs/tool-schemas.json so documented schemas cannot drift from code. */
const conn = await connectAs(undefined, { LOG_LEVEL: 'error' });
try {
  const { tools } = await conn.client.listTools();
  const out = path.join(projectRoot(), 'docs', 'tool-schemas.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(tools, null, 2)}\n`);
  process.stderr.write(`Wrote ${tools.length} tool definitions to ${out}\n`);
} finally {
  await conn.close();
}
