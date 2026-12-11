'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const script = fs.readFileSync(path.join(__dirname, '../scripts/build-macos-app.sh'), 'utf8');
assert.match(script, /THREEF_SWIFT_SOURCES=\(\)/, 'the native Only Chat build must gather the complete 3F Swift source set');
assert.match(script, /find "\$THREEF_SOURCE_ROOT" -maxdepth 1 -type f -name '\*\.swift'/, 'the native build must include newly added 3F source dependencies automatically');
assert.match(script, /ThreeFBrowserApp\.swift/, 'the native build must exclude the 3F app entry point to avoid a duplicate main');
assert.match(script, /"\$\{THREEF_SWIFT_SOURCES\[@\]\}"/, 'swiftc must receive the collected source files as separate arguments');
console.log('macOSBuildDependencies passed');
