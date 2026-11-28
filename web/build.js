// สร้าง web/validator.bundle.js จาก check-base64.js ตัวจริง:  npm run build:web
const path = require('path');
require('esbuild').build({
  entryPoints: [path.join(__dirname, 'entry.js')],
  outfile: path.join(__dirname, 'validator.bundle.js'),
  bundle: true,
  minify: true,
  platform: 'browser',
  target: ['es2019'],
  alias: { zlib: path.join(__dirname, 'zlib-shim.js') },
  logLevel: 'info',
}).catch(() => process.exit(1));
