# Base64 Image Checker

ตรวจรูป base64 ว่าโครงสร้างไฟล์สมบูรณ์และไม่มี script แฝง

## ไฟล์ที่เป็นโค้ดจริง
- `check-base64.js` — `FileTypeValidator.matchesExtension(base64, ext)` (Node)
- `service.js` — `checkBase64Image(payload)` ที่หน้าเว็บเรียก (โหมดคอม / โหมดมือถือ)
- `test-files/` — ชุดเทสต์ (`run-tests.js`, `run-base64-edge.js`, `run-service-tests.js`, `run-phone-tests.js`)

## หน้าเว็บ
- `index.html`, `style.css`, `app.js`, `service.js`
- `web/validator.bundle.js` — สร้างจาก `check-base64.js` ตัวจริง (เบราว์เซอร์ไม่มี Buffer/zlib จึงต้อง bundle) **ต้อง commit ไฟล์นี้ด้วย** ไม่งั้นเว็บ (GitHub Pages / Vercel) ใช้ไม่ได้
- คอม: เลือก/ลากไฟล์ได้ ตัดสินตามนามสกุล + โครงสร้างต้องสมบูรณ์
- มือถือ: ถ่ายภาพอย่างเดียว ตัดสินจากเนื้อไฟล์ (magic bytes) ไม่ยึดนามสกุล
- รูปที่ผ่านเก็บใน IndexedDB ของเบราว์เซอร์ กดตรวจซ้ำได้ (ส่งเฉพาะ base64 ไม่ส่งชื่อไฟล์)

## คำสั่ง
```
npm install        # เฉพาะตอนต้อง build เว็บใหม่
npm run build:web  # แก้ check-base64.js แล้วต้องรันก่อน deploy เว็บ
npm test           # รันเทสต์ทั้งหมด (Node + bundle เบราว์เซอร์)
python test-files/make-phone-tests.py   # สร้างไฟล์ตัวอย่างจากมือถือใหม่ (ต้องมี Pillow)
```

## นโยบาย "มือถือเป็นหลัก"
- รับ JPEG / HEIC / HEIF / AVIF / PNG / WebP / GIF / TIFF(DNG) / BMP ที่ถ่ายจากกล้อง
- JPEG มีข้อมูลต่อท้าย EOI ได้ (Motion Photo, HDR gain map, vendor data)
- ขนาดภาพ: แต่ละด้านไม่เกิน 65535 px และรวมไม่เกิน 400 MP (รองรับ 200 MP และพาโนรามา)
- โหมดมือถือ: ถ้าเป็นรูปจริงตาม magic bytes แต่โครงสร้างภายในแปลก → ผ่านพร้อม warning (ไม่ตก) ยังตกเมื่อ "ไม่ใช่รูป" หรือ "พบ script แฝง"
- เคสในชุดเทสต์ที่ขัดนโยบายนี้ (ข้าม): `invalid-jpg-05-data-after-eoi.jpg`
- สแกน script ใช้ pattern ที่ไม่บังเอิญตรงในข้อมูลไบนารีของรูปใหญ่ (เช่น `<svg` ต้องตามด้วยช่องว่าง/`>`, event handler ต้องอยู่ในแท็ก)
