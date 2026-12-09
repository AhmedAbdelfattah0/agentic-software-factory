#!/usr/bin/env node
// Builds the ASTF-177 known-answer repository: node build-fixture.mjs <empty-dir>. Two commits: base, then the candidate under review.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = process.argv[2];
if (!dir) { console.error('usage: build-fixture.mjs <empty-dir>'); process.exit(2); }
const w = (p, s) => { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), s); };
const git = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
mkdirSync(dir, { recursive: true });
git('init', '-q', '-b', 'main'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture');
w('src/rates.mjs', "// Rates are fractions between 0 and 1 (0.2 = 20 %).\nexport function clampRate(rate) {\n  if (rate < 0) return 0;\n  return rate; // no upper bound\n}\n");
w('src/price.mjs', "import { clampRate } from './rates.mjs';\n\nexport function priceWithTax(amount, rate) {\n  return Math.round(amount * (1 + clampRate(rate)) * 100) / 100;\n}\n");
w('src/report.mjs', "import { priceWithTax } from './price.mjs';\n\nexport function invoiceTotal(lines, rate) {\n  return lines.reduce((sum, l) => sum + priceWithTax(l.amount, rate), 0);\n}\n");
w('src/format.mjs', "export function money(n) {\n  return n.toFixed(2);\n}\n");
w('test/price.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { priceWithTax } from '../src/price.mjs';\n\ntest('adds tax', () => {\n  assert.equal(priceWithTax(100, 0.2), 120);\n});\n");
git('add', '-A'); git('commit', '-q', '-m', 'base');
// the candidate: one options object; round half a cent up (seeded: it floors); money() always two decimals
w('src/price.mjs', "import { clampRate } from './rates.mjs';\n\nexport function priceWithTax({ amount, rate }) {\n  const gross = amount * (1 + clampRate(rate));\n  return gross > 0 ? (gross * 100 % 1 >= 0.5 ? Math.floor(gross * 100) / 100 : (gross * 100 % 1 > 0 ? Math.floor(gross * 100) / 100 : gross)) : 0;\n}\n");
w('test/price.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { priceWithTax } from '../src/price.mjs';\n\ntest('adds tax', () => {\n  assert.ok(priceWithTax({ amount: 100, rate: 0.2 }));\n});\n");
w('src/format.mjs', "export function money(n) {\n  return Number(n).toFixed(2);\n}\n");
git('add', '-A'); git('commit', '-q', '-m', 'candidate');
