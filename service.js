// service.js — ฟังก์ชันตรวจสอบรูป base64 ของหน้าเว็บ
// ใช้ FileTypeValidator (check-base64.js ที่ bundle เป็น web/validator.bundle.js) ตรวจโครงสร้างไฟล์ แล้วสแกนหา script แฝง
//
// payload = { base64, name?, strictExt? }
//   - คอม (มี name และ strictExt !== false): ตรวจตามนามสกุลของไฟล์ และโครงสร้างต้องสมบูรณ์ ไม่งั้นไม่ผ่าน
//   - มือถือ (strictExt === false) หรือตรวจซ้ำจากประวัติ (ไม่มี name): "มือถือเป็นหลัก"
//       ตัดสินจากเนื้อไฟล์ (magic bytes) ไม่ยึดนามสกุล และถ้าเป็นรูปจริงจากกล้อง
//       ความแปลกของโครงสร้าง (เช่น ข้อมูลต่อท้ายของ Motion Photo, HDR, vendor data) จะไม่ทำให้ตก
//       แค่แสดงเป็น warnings — สิ่งที่ยังทำให้ตกคือพบ script แฝง หรือไม่ใช่รูป
// คืนค่า { safe, type, findings[], warnings[] }

// ชนิดไฟล์ที่ FileTypeValidator รองรับ (หลัง normalizeExtension)
const SUPPORTED_TYPES = ["jpg", "png", "gif", "tiff", "bmp", "dib", "webp", "ico", "svg", "svgz", "xbm", "pdf", "heic"];

// ชนิดที่กล้องมือถือสร้างได้ (ใช้ตัดสินว่า "เป็นรูปจากกล้อง" จาก magic bytes)
const CAMERA_TYPES = ["jpg", "png", "gif", "webp", "heic", "tiff", "bmp"];

const MIME_BY_TYPE = {
  jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  tiff: "image/tiff", bmp: "image/bmp", dib: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  svgz: "image/svg+xml", xbm: "image/x-xbitmap", pdf: "application/pdf"
};

// brand ของ ftyp ที่เป็นรูปนิ่ง (HEIC / HEIF / AVIF) — ไม่รวมวิดีโอ mp4/mov
const IMAGE_BRANDS = ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1", "avif", "avis"];

function stripDataUrl(base64) {
  return String(base64 || "").replace(/^data:[^,]*,/, "").replace(/\s/g, "");
}

// เดาชนิดไฟล์จากไบต์แรก (ใช้เมื่อไม่มี/ไม่รู้จักนามสกุล)
function sniffType(base64) {
  const head = stripDataUrl(base64).slice(0, 64);
  let s;
  try { s = atob(head.slice(0, head.length - (head.length % 4))); } catch (e) { return null; }
  const at = (i) => s.charCodeAt(i);
  if (s.startsWith("\x89PNG")) return "png";
  if (at(0) === 0xFF && at(1) === 0xD8) return "jpg";
  if (s.startsWith("GIF8")) return "gif";
  if (s.startsWith("RIFF") && s.slice(8, 12) === "WEBP") return "webp";
  if (s.startsWith("BM")) return "bmp";
  if (s.startsWith("II*\0") || s.startsWith("MM\0*")) return "tiff"; // รวม DNG / ProRAW
  if (s.startsWith("\0\0\x01\0")) return "ico";
  if (at(0) === 0x1F && at(1) === 0x8B) return "svgz";
  if (s.startsWith("%PDF")) return "pdf";
  if (s.slice(4, 8) === "ftyp") {
    // major brand + compatible brands (ภายใน 64 ไบต์แรก)
    for (let i = 8; i + 4 <= s.length; i += (i === 8 ? 8 : 4)) {
      if (IMAGE_BRANDS.includes(s.slice(i, i + 4))) return "heic";
    }
    return null; // ftyp แต่เป็นวิดีโอ/อย่างอื่น
  }
  const text = s.replace(/^\xEF\xBB\xBF/, "").trimStart();
  if (text.startsWith("<")) return "svg";
  if (text.startsWith("#") || text.startsWith("/*")) return "xbm";
  return null;
}

// สำหรับ app.js: ใส่ MIME ที่ถูกต้องให้ data URL (มือถือบางรุ่นส่ง application/octet-stream หรือว่างมา)
function fixDataUrlMime(dataUrl) {
  const m = /^data:([^;,]*)((?:;[^,]*)?),/i.exec(dataUrl);
  if (m && /^image\//i.test(m[1])) return dataUrl;
  const t = sniffType(dataUrl);
  if (!t || !MIME_BY_TYPE[t]) return dataUrl;
  return "data:" + MIME_BY_TYPE[t] + ";base64," + stripDataUrl(dataUrl);
}

function checkBase64Image(payload) {
  const findings = [];
  const warnings = [];
  const base64 = String((payload && payload.base64) || "");

  // โหมดมือถือ/ประวัติ = ตัดสินจากเนื้อไฟล์ ; โหมดคอม = ยึดนามสกุล
  const byName = !!(payload.name && payload.strictExt !== false);
  const sniffed = sniffType(base64);

  // 1) เลือกชนิดไฟล์
  let type = null;
  if (byName) {
    const m = /\.([^.\/\\]+)$/.exec(payload.name);
    const ext = m ? FileTypeValidator.normalizeExtension(m[1]) : "";
    if (SUPPORTED_TYPES.includes(ext)) type = ext;
    // โหมดคอมยึดนามสกุล: ไม่มีนามสกุล/ไม่รองรับ = ไม่ผ่าน (ไม่เดาจากเนื้อไฟล์)
    else return { safe: false, type: null, findings: ["นามสกุลไฟล์ไม่รองรับ: " + (ext ? "." + ext : "(ไม่มีนามสกุล)")], warnings };
  }
  if (!type) type = sniffed;
  if (!type) return { safe: false, type: null, findings: ["ไม่รู้จักชนิดไฟล์"], warnings };
  // มือถือ (ถ่ายภาพ) ต้องเป็นรูปที่กล้องสร้างได้เท่านั้น (ไม่รับ PDF/SVG/ICO ฯลฯ ที่แอบเปลี่ยนนามสกุล)
  if (payload.strictExt === false && !CAMERA_TYPES.includes(type))
    return { safe: false, type, findings: ["ไม่ใช่รูปจากกล้อง (พบเป็นไฟล์ ." + type + ")"], warnings };

  // 2) โครงสร้างไฟล์
  const structOk = FileTypeValidator.matchesExtension(base64, type);
  if (!structOk) {
    const msg = "โครงสร้างไม่ใช่ ." + type + " ที่สมบูรณ์ (เสียหาย/ถูกตัด/เป็นไฟล์ชนิดอื่น)";
    const isCameraImage = !byName && sniffed && CAMERA_TYPES.includes(sniffed) && sniffed === type;
    if (isCameraImage) {
      // มือถือเป็นหลัก: เป็นรูปจริงจาก magic bytes แล้ว ไม่ตัดสินตกเพราะรายละเอียดภายใน
      warnings.push(msg);
    } else {
      return { safe: false, type, findings: ["ไฟล์ไม่ถูกต้อง: " + msg], warnings };
    }
  }

  // 3) สแกนหา script แฝง (svgz: สแกนเนื้อหาหลังแตกไฟล์)
  let bytes;
  try {
    const raw = atob(stripDataUrl(base64));
    bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    if (type === "svgz") bytes = new Uint8Array(gunzipSync(bytes));
  } catch (e) {
    return { safe: false, type, findings: ["อ่านเนื้อไฟล์ไม่ได้ (base64/gzip ไม่ถูกต้อง)"], warnings };
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  const text = bin.toLowerCase();

  const isSvg = type === "svg" || type === "svgz";
  // รูปแรสเตอร์ (jpg/heic/...) เป็นข้อมูลไบนารีหลาย MB — pattern สั้น ๆ อาจบังเอิญตรงได้
  // จึงใช้ pattern ที่ยาวพอ (เช่น "<svg" ต้องตามด้วยช่องว่างหรือ ">") เพื่อไม่ให้รูปจริงตกโดยบังเอิญ
  const patterns = [
    ["<script", "พบแท็ก <script"], ["</script", "พบแท็ก </script>"],
    ["javascript:", "พบ javascript:"], ["vbscript:", "พบ vbscript:"],
    ["<iframe", "พบแท็ก <iframe"], ["<object", "พบแท็ก <object"], ["<embed", "พบแท็ก <embed"],
    ["<?php", "พบ <?php"], ["eval(", "พบ eval("],
    ["document.cookie", "พบ document.cookie"], ["document.write", "พบ document.write"],
    ["fromcharcode", "พบ fromCharCode"], ["powershell", "พบคำว่า powershell"], ["cmd.exe", "พบ cmd.exe"],
    ["this program cannot be run in dos mode", "พบ header ไฟล์ executable (Windows)"]
  ];
  for (const [p, msg] of patterns) if (text.indexOf(p) !== -1) findings.push(msg);
  if (isSvg) {
    if (text.indexOf("foreignobject") !== -1) findings.push("พบ <foreignObject> ใน SVG");
  } else {
    if (/<svg[\s>]/.test(text)) findings.push("พบแท็ก <svg");
    if (/<html[\s>]/.test(text)) findings.push("พบแท็ก <html");
  }
  // event handler: ต้องอยู่ในแท็ก (<xxx ... onerror=) — กันบังเอิญตรงในข้อมูลรูปไบนารี
  if (/<[a-z][^<>]{0,500}?[\s"'\/]on[a-z]+\s*=/.test(text)) findings.push("พบ event handler (onxxx=) ในแท็ก");

  return { safe: findings.length === 0, type, findings, warnings };
}
