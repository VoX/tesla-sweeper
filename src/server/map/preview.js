// Render a move map without Slack: node src/server/map/preview.js <lat> <lng> [out.png] [YYYY-MM-DD]
import { writeFileSync } from 'node:fs';
import { buildMoveMap } from './index.js';
const [lat, lng, out = '/tmp/move-map.png', today = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
const r = await buildMoveMap({ lat: +lat, lng: +lng, todayET: today, title: 'Preview: where to move', subtitle: `${(+lat).toFixed(5)}, ${(+lng).toFixed(5)} on ${today}` });
writeFileSync(out, r.png);
console.log(`${out}: ${r.png.length} bytes, ${r.curbs.length} curbs (${r.curbs.map((c) => `${c.street} ${c.parity} ${c.status}${c.n ? ' #' + c.n : ''}`).join('; ')})`);
console.log(r.lines.join('\n'));
