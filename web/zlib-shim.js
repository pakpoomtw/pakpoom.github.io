// เบราว์เซอร์ไม่มี zlib ของ Node: ใช้ pako แทน (เฉพาะ gunzipSync ที่ check-base64.js ใช้)
const pako = require('pako');
const { Buffer } = require('buffer');

function gunzipSync(input, options) {
  const max = options && options.maxOutputLength;
  const chunks = [];
  let total = 0;
  const inflator = new pako.Inflate();
  inflator.onData = (chunk) => {
    total += chunk.length;
    if (max && total > max) throw new RangeError('output exceeds maxOutputLength');
    chunks.push(chunk);
  };
  inflator.push(input, true);
  if (inflator.err) throw new Error(inflator.msg || 'gunzip failed');
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.length)));
}

module.exports = { gunzipSync };
