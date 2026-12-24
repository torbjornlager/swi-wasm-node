'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const pin = require('../../dependencies/swi-wasm.json');
const bundle = process.argv[2] || path.join(__dirname, '../..', pin.bundle);
const SWIPL = require(path.resolve(bundle));
(async () => {
  const engine = await SWIPL({arguments: ['-q']});
  const result = engine.prolog.query('current_prolog_flag(version, V)').once();
  const [major, minor, patch] = pin.engine_version.split('.').map(Number);
  assert.equal(result.V, major * 10000 + minor * 100 + patch);
  console.log('Verified SWI-Prolog', pin.engine_version);
})().catch(error => { console.error(error); process.exitCode = 1; });
