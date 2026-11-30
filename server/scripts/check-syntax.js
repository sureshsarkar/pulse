// Fast safety net: every server .js file must at least parse. Used by `npm run check` and CI.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const skip = new Set(['node_modules', 'uploads', '.git']);
const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) files.push(full);
  }
})(root);

let bad = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { bad += 1; console.error(`SYNTAX ERROR in ${path.relative(root, f)}\n${e.stderr}`); }
}
console.log(`${files.length - bad}/${files.length} server files parse OK`);
process.exit(bad ? 1 : 0);
