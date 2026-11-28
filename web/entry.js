// จุดเริ่มของ bundle สำหรับเบราว์เซอร์: เปิดให้ service.js ใช้ FileTypeValidator และ gunzipSync
const { Buffer } = require('buffer');
window.Buffer = window.Buffer || Buffer;
window.FileTypeValidator = require('../check-base64');
window.gunzipSync = require('zlib').gunzipSync;
