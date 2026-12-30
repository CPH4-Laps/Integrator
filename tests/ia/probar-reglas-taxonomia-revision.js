#!/usr/bin/env node
'use strict';
const r = require('../../scripts/reglas-taxonomia-revision.js');
const { spawnSync } = require('child_process');
const out = spawnSync(process.execPath, [require('path').join(__dirname, '..', '..', 'scripts', 'reglas-taxonomia-revision.js')], { encoding: 'utf8' });
if (out.status !== 0) {
  process.stdout.write(out.stdout || '');
  process.stderr.write(out.stderr || '');
  process.exit(out.status || 1);
}
if (!/ok 14/.test(out.stdout)) {
  console.log('salida inesperada');
  process.exit(1);
}
console.log(out.stdout.trim());
