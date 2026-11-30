'use strict';

const zlib = require('zlib');

const MAX_DIMENSION = 65535; // Max width/height of an image in pixels (JPEG limit)
const MAX_PIXELS = 400 * 1000 * 1000; // Max width x height (400 MP: covers 200 MP phones and panoramas)
const MAX_SVG_BYTES = 10 * 1024 * 1024; // Max size of an SVG after gunzip (protects against zip bombs)

// Different extensions that mean the same file type
const EXTENSION_ALIASES = new Map([
    ['jpeg', 'jpg'],
    ['pjp', 'jpg'],
    ['pjpeg', 'jpg'],
    ['jfif', 'jpg'],
    ['tif', 'tiff'],
    ['heif', 'heic'],
    ['avif', 'heic'], // AVIF uses the same ISO-BMFF container as HEIF
]);

// ftyp brands for HEIF still images (HEVC-coded or generic image items)
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'mif1', 'mif2', 'avif', 'avis']);

// Lookup table for CRC-32 (used to check PNG chunks)
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

class FileTypeValidator {
    /**
     * Normalize file extension.
     * Example: ".JPEG" -> "jpg", ".PDF" -> "pdf", ".TIF" -> "tiff", ".HEIF" -> "heic"
     * @param {string} extension
     * @returns {string}
     */
    static normalizeExtension(extension) {
        // Convert to string, lowercase it, and remove the leading dot
        const ext = String(extension).toLowerCase().replace(/^\./, '');
        // Treat aliases (jpeg, pjp, pjpeg, jfif -> jpg, tif -> tiff, heif -> heic) as the same type
        return EXTENSION_ALIASES.get(ext) || ext;
    }

    /**
     * Decode base64 string to Buffer.
     * Remove "data:...;base64," if present.
     * @param {string} base64
     * @returns {Buffer|null} null if the input not valid base64
     */
    static toBuffer(base64) {
        // Input must be a string
        if (typeof base64 !== 'string') {
            return null; // Not a string, so it cannot be base64
        }

        // Remove data URI prefix and whitespace
        const clean = base64.replace(/^data:[^,]*,/, '').replace(/\s/g, '');

        // Check string is valid base64 (only contains A-Z, a-z, 0-9, +, /, and = padding).
        // Do not use a repeated group like (?:[A-Za-z0-9+/]{4})*: on a multi-MB photo it overflows
        // the regex stack (worse on mobile browsers) and the valid image would be rejected.
        if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
            return null; // Invalid base64 format
        }

        // Decode base64 to Buffer
        return Buffer.from(clean, 'base64');
    }

    /**
     * Check that the content matches the extension.
     * Support: pdf, png, jpg, jpeg, pjp, pjpeg, jfif, tiff, tif, gif, svg, svgz, bmp, dib, webp, ico, xbm, heic, heif
     * If the extension is missing (null, undefined, empty), the type is detected from the content instead,
     * and the result is true when the content is any supported valid file.
     * @param {string} base64 base64 content, with or without a data URI prefix
     * @param {string} [extension] e.g. "jpg", ".pdf" (optional)
     * @returns {boolean}
     */
    static matchesExtension(base64, extension) {
        try {
            const buffer = FileTypeValidator.toBuffer(base64);
            if (!buffer) {
                return false;
            }

            // No extension given: detect the type from the content
            if (FileTypeValidator.isMissingExtension(extension)) {
                return FileTypeValidator.detectFromBuffer(buffer) !== null;
            }

            return FileTypeValidator.validateBuffer(buffer, FileTypeValidator.normalizeExtension(extension));
        } catch (error) {
            return false; // Any unexpected error means the file is not accepted
        }
    }

    /**
     * Find the extension of a file from its base64 content (used when no extension is sent).
     * The content must pass the full validation of that type, not just the signature check.
     * Example: PNG data -> "png", JPEG data -> "jpg", HEIF data -> "heic"
     * @param {string} base64 base64 content, with or without a data URI prefix
     * @returns {string|null} normalized extension, or null if unknown/invalid/corrupt
     */
    static detectExtension(base64) {
        try {
            const buffer = FileTypeValidator.toBuffer(base64);
            return buffer ? FileTypeValidator.detectFromBuffer(buffer) : null;
        } catch (error) {
            return null;
        }
    }

    /**
     * @param {*} extension
     * @returns {boolean} true if no usable extension was given
     */
    static isMissingExtension(extension) {
        return extension === null || extension === undefined
            || FileTypeValidator.normalizeExtension(String(extension).trim()) === '';
    }

    /**
     * Run the validator of one (already normalized) extension.
     * @param {Buffer} buffer
     * @param {string} ext
     * @returns {boolean}
     */
    static validateBuffer(buffer, ext) {
        switch (ext) {
            case 'jpg':
                return FileTypeValidator.isValidJpeg(buffer);
            case 'pdf':
                return FileTypeValidator.isValidPdf(buffer);
            case 'png':
                return FileTypeValidator.isValidPng(buffer);
            case 'gif':
                return FileTypeValidator.isValidGif(buffer);
            case 'tiff':
                return FileTypeValidator.isValidTiff(buffer);
            case 'bmp':
                return FileTypeValidator.isValidBmp(buffer);
            case 'dib':
                return FileTypeValidator.isValidDibFile(buffer);
            case 'webp':
                return FileTypeValidator.isValidWebp(buffer);
            case 'ico':
                return FileTypeValidator.isValidIco(buffer);
            case 'svg':
                return FileTypeValidator.isValidSvg(buffer);
            case 'svgz':
                return FileTypeValidator.isValidSvgz(buffer);
            case 'xbm':
                return FileTypeValidator.isValidXbm(buffer);
            case 'heic':
                return FileTypeValidator.isValidHeif(buffer);
            default:
                return false;
        }
    }

    /**
     * Guess the extensions from the first bytes (magic numbers), most likely first.
     * Types without a magic number (svg, xbm, headerless dib) are listed last as text/raw fallbacks.
     * @param {Buffer} buffer
     * @returns {string[]} candidate extensions
     */
    static candidatesFromSignature(buffer) {
        const startsWith = (...bytes) => bytes.every((byte, i) => buffer[i] === byte);
        const ascii = (start, end) => buffer.toString('latin1', start, end);

        if (startsWith(0xff, 0xd8)) {
            return ['jpg'];
        }
        if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
            return ['png'];
        }
        if (ascii(0, 3) === 'GIF') {
            return ['gif'];
        }
        if (ascii(0, 5) === '%PDF-') {
            return ['pdf'];
        }
        if (startsWith(0x49, 0x49, 0x2a, 0x00) || startsWith(0x4d, 0x4d, 0x00, 0x2a)) {
            return ['tiff'];
        }
        if (startsWith(0x42, 0x4d)) { // "BM"
            return ['bmp'];
        }
        if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
            return ['webp'];
        }
        if (ascii(4, 8) === 'ftyp') {
            return ['heic'];
        }
        if (startsWith(0x00, 0x00, 0x01, 0x00)) {
            return ['ico'];
        }
        if (startsWith(0x1f, 0x8b)) {
            return ['svgz'];
        }
        // No magic number: SVG and XBM are text, a bare DIB starts with its header size
        return ['svg', 'xbm', 'dib'];
    }

    /**
     * Detect the extension from the content. A candidate is accepted only if the
     * full validator for it passes.
     * @param {Buffer} buffer
     * @returns {string|null}
     */
    static detectFromBuffer(buffer) {
        for (const ext of FileTypeValidator.candidatesFromSignature(buffer)) {
            try {
                if (FileTypeValidator.validateBuffer(buffer, ext)) {
                    return ext;
                }
            } catch (error) {
                // This candidate failed (e.g. broken gzip), try the next one
            }
        }
        return null;
    }

    /**
     * Check that width and height are positive integers and not too large.
     * @param {number} width
     * @param {number} height
     * @returns {boolean}
     */
    static isValidSize(width, height) {
        return Number.isInteger(width) && Number.isInteger(height)
            && width > 0 && height > 0
            && width <= MAX_DIMENSION && height <= MAX_DIMENSION
            && width * height <= MAX_PIXELS;
    }

    // ---------------------------------------------------------------------
    // JPEG
    // ---------------------------------------------------------------------

    /**
     * Check JPEG segments from SOI to EOI.
     * Requires a frame header (SOF) (width x height), a scan (SOS) (pixel data) and an EOI. Data after EOI is allowed.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidJpeg(buffer) {
        const length = buffer.length; // Total file size in bytes
        // File must start with SOI marker (FF D8) and be long enough
        if (length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
            return false;
        }

        let pos = 2; // Current read position (skip the 2-byte SOI)
        let hasFrame = false; // True once a valid frame header (size info) is found
        let hasScan = false; // True once the image data (scan) is found

        // Walk through the file one marker at a time
        while (pos + 1 < length) {
            // Every marker must start with 0xFF
            if (buffer[pos] !== 0xff) {
                return false; // Unexpected byte, file is corrupt
            }
            // Extra 0xFF bytes are allowed as padding
            if (buffer[pos + 1] === 0xff) { // fill byte
                pos++; // Skip one padding byte
                continue; // Check again from the next byte
            }

            const marker = buffer[pos + 1]; // The marker type byte
            pos += 2; // Move past the 0xFF and the marker byte

            // EOI marker means end of the image
            if (marker === 0xd9) { // EOI ends the image (trailing data is allowed)
                // Valid if we saw a frame and a scan. Data after EOI is allowed: phones append
                // Motion Photo video, HDR gain maps, vendor data or padding after the image.
                return hasFrame && hasScan;
            }
            // These markers have no length or data, so just skip them
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { // standalone markers
                continue;
            }
            // Reject invalid markers or not enough bytes left to read the length
            if (marker === 0x00 || marker === 0xd8 || pos + 2 > length) {
                return false;
            }

            // Read the 2-byte segment length (includes these 2 bytes)
            const segmentLength = buffer.readUInt16BE(pos);
            // Length must be at least 2 and must not go past the end of the file
            if (segmentLength < 2 || pos + segmentLength > length) {
                return false;
            }

            // Check if this marker is a frame header (SOFn) that holds image size
            const isFrameHeader = marker >= 0xc0 && marker <= 0xcf
                && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc; // Exclude DHT, JPG, DAC
            if (isFrameHeader) {
                // Frame header needs at least 8 bytes to hold size info
                if (segmentLength < 8) {
                    return false;
                }
                const height = buffer.readUInt16BE(pos + 3); // Image height in pixels
                const width = buffer.readUInt16BE(pos + 5); // Image width in pixels
                // Reject zero or too-large sizes (protects against huge images)
                if (!FileTypeValidator.isValidSize(width, height)) {
                    return false;
                }
                hasFrame = true; // Frame header is valid
            }

            pos += segmentLength; // Jump to the next marker

            // SOS marker means compressed image data follows
            if (marker === 0xda) { // start of scan: skip the compressed image data
                // A scan without a frame header is invalid
                if (!hasFrame) {
                    return false;
                }
                hasScan = true; // Image data found
                // Skip the compressed data and find the next real marker
                pos = FileTypeValidator.skipScanData(buffer, pos);
                // -1 means no valid marker found, so the file is broken
                if (pos === -1) {
                    return false;
                }
            }
        }

        // Reached the end without a proper EOI marker
        return false;
    }

    /**
     * Skip entropy-coded data after SOS. Inside it, 0xFF is only valid
     * when followed by 0x00 (stuffing) or RST0-RST7.
     * @param {Buffer} buffer
     * @param {number} start
     * @returns {number} index of the next real marker, or -1 if none
     */
    static skipScanData(buffer, start) {
        let pos = start; // Current search position
        while (true) {
            // Find the next 0xFF byte (possible marker start)
            pos = buffer.indexOf(0xff, pos);
            // No more 0xFF or no byte after it: no marker found
            if (pos === -1 || pos + 1 >= buffer.length) {
                return -1;
            }

            const next = buffer[pos + 1]; // Byte right after 0xFF
            // 0xFF00 (stuffed byte) and RST0-RST7 are part of the image data
            if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
                pos += 2; // Skip both bytes and keep searching
            } else if (next === 0xff) {
                pos++; // Padding byte, move one step and check again
            } else {
                return pos; // Found a real marker, return its position
            }
        }
    }

    // ---------------------------------------------------------------------
    // PDF
    // ---------------------------------------------------------------------

    /**
     * Check PDF header, trailer (%%EOF) and that startxref points to a real xref/object.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidPdf(buffer) {
        const length = buffer.length; // Total file size in bytes
        // File must start with "%PDF-1.x" or "%PDF-2.x"
        if (!/^%PDF-[12]\.\d/.test(buffer.subarray(0, 8).toString('latin1'))) {
            return false;
        }

        // Read the last 1024 bytes as text (the PDF trailer lives here)
        const tail = buffer.subarray(Math.max(0, length - 1024)).toString('latin1');
        const eofIndex = tail.lastIndexOf('%%EOF'); // Find the last end-of-file marker
        // Must have %%EOF and only whitespace after it
        if (eofIndex === -1 || tail.slice(eofIndex + 5).trim() !== '') {
            return false;
        }

        // Find "startxref <number>" right before %%EOF
        const match = /startxref\s+(\d+)\s*$/.exec(tail.slice(0, eofIndex));
        // No startxref means the PDF is incomplete
        if (!match) {
            return false;
        }

        const offset = Number(match[1]); // Byte position of the xref table
        // Offset must point inside the file
        if (offset >= length) {
            return false;
        }

        // Read a few bytes at that offset to see what is there
        const target = buffer.subarray(offset, offset + 32).toString('latin1');
        // It must be an "xref" table or an object like "12 0 obj"
        return /^(xref|\d+\s+\d+\s+obj)/.test(target);
    }

    // ---------------------------------------------------------------------
    // PNG
    // ---------------------------------------------------------------------

    /**
     * Calculate CRC-32 of buffer[start, end).
     * @param {Buffer} buffer
     * @param {number} start
     * @param {number} end
     * @returns {number} unsigned 32-bit CRC
     */
    static crc32(buffer, start, end) {
        let crc = 0xffffffff;
        for (let i = start; i < end; i++) {
            crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
        }
        return (crc ^ 0xffffffff) >>> 0;
    }

    /**
     * Check PNG signature, then every chunk (length + CRC).
     * Requires IHDR first (valid size), at least one IDAT, and IEND as the very last chunk.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidPng(buffer) {
        const length = buffer.length;
        const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        if (length < 45 || !signature.every((byte, i) => buffer[i] === byte)) {
            return false;
        }

        // Allowed bit depths for each color type
        const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

        let pos = 8; // Skip the signature
        let isFirst = true; // The first chunk must be IHDR
        let hasData = false; // True once an IDAT chunk is found

        while (pos + 12 <= length) {
            const size = buffer.readUInt32BE(pos); // Chunk data length
            const type = buffer.toString('latin1', pos + 4, pos + 8); // Chunk type (4 letters)
            const dataStart = pos + 8;
            const dataEnd = dataStart + size;
            const chunkEnd = dataEnd + 4; // 4 bytes CRC after the data

            if (chunkEnd > length || !/^[A-Za-z]{4}$/.test(type)) {
                return false;
            }

            if (isFirst) {
                if (type !== 'IHDR' || size !== 13) {
                    return false;
                }
                const width = buffer.readUInt32BE(dataStart);
                const height = buffer.readUInt32BE(dataStart + 4);
                const bitDepth = buffer[dataStart + 8];
                const colorType = buffer[dataStart + 9];
                if (!FileTypeValidator.isValidSize(width, height)
                    || !depths[colorType] || !depths[colorType].includes(bitDepth)
                    || buffer[dataStart + 10] !== 0 // compression method
                    || buffer[dataStart + 11] !== 0 // filter method
                    || buffer[dataStart + 12] > 1) { // interlace method (0 or 1)
                    return false;
                }
                isFirst = false;
            } else if (type === 'IHDR') {
                return false; // IHDR can only appear once
            }

            // CRC covers the chunk type and data
            if (FileTypeValidator.crc32(buffer, pos + 4, dataEnd) !== buffer.readUInt32BE(dataEnd)) {
                return false;
            }

            if (type === 'IDAT') {
                hasData = true;
            }
            if (type === 'IEND') {
                // IEND must be empty, come after image data, and be the end of the file
                return size === 0 && hasData && chunkEnd === length;
            }

            pos = chunkEnd; // Next chunk
        }

        return false; // No IEND found
    }

    // ---------------------------------------------------------------------
    // GIF
    // ---------------------------------------------------------------------

    /**
     * Skip GIF data sub-blocks (size byte + data ... ending with a 0 size byte).
     * @param {Buffer} buffer
     * @param {number} start
     * @returns {number} position after the terminator, or -1 if broken
     */
    static skipGifSubBlocks(buffer, start) {
        let pos = start;
        while (pos < buffer.length) {
            const size = buffer[pos++];
            if (size === 0) {
                return pos; // Terminator found
            }
            pos += size;
        }
        return -1; // Ran out of data
    }

    /**
     * Check GIF header, screen size, then every block until the trailer (0x3B).
     * Requires at least one image and nothing after the trailer.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidGif(buffer) {
        const length = buffer.length;
        if (length < 14) {
            return false;
        }
        const header = buffer.toString('latin1', 0, 6);
        if (header !== 'GIF87a' && header !== 'GIF89a') {
            return false;
        }
        if (!FileTypeValidator.isValidSize(buffer.readUInt16LE(6), buffer.readUInt16LE(8))) {
            return false;
        }

        const flags = buffer[10];
        let pos = 13; // After the logical screen descriptor
        if (flags & 0x80) { // Global color table follows
            pos += 3 * (1 << ((flags & 0x07) + 1));
        }

        let hasImage = false;
        while (pos < length) {
            const block = buffer[pos++];
            if (block === 0x3b) { // Trailer: must be the last byte
                return hasImage && pos === length;
            }
            if (block === 0x21) { // Extension block: label + sub-blocks
                if (pos >= length) {
                    return false;
                }
                pos = FileTypeValidator.skipGifSubBlocks(buffer, pos + 1);
            } else if (block === 0x2c) { // Image descriptor
                if (pos + 9 > length) {
                    return false;
                }
                const width = buffer.readUInt16LE(pos + 4);
                const height = buffer.readUInt16LE(pos + 6);
                const localFlags = buffer[pos + 8];
                if (!width || !height) {
                    return false;
                }
                pos += 9;
                if (localFlags & 0x80) { // Local color table follows
                    pos += 3 * (1 << ((localFlags & 0x07) + 1));
                }
                if (pos >= length) {
                    return false;
                }
                const minCodeSize = buffer[pos++]; // LZW minimum code size
                if (minCodeSize < 2 || minCodeSize > 8) {
                    return false;
                }
                pos = FileTypeValidator.skipGifSubBlocks(buffer, pos);
                hasImage = true;
            } else {
                return false; // Unknown block
            }
            if (pos === -1) {
                return false;
            }
        }

        return false; // No trailer found
    }

    // ---------------------------------------------------------------------
    // TIFF
    // ---------------------------------------------------------------------

    /**
     * Check TIFF header and every IFD (image file directory).
     * Each IFD needs width, height and strip/tile data that stays inside the file.
     * Classic TIFF only (BigTIFF is not supported).
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidTiff(buffer) {
        const length = buffer.length;
        if (length < 8) {
            return false;
        }

        // "II" = little endian, "MM" = big endian
        const little = buffer[0] === 0x49 && buffer[1] === 0x49;
        const big = buffer[0] === 0x4d && buffer[1] === 0x4d;
        if (!little && !big) {
            return false;
        }
        const u16 = (offset) => (little ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset));
        const u32 = (offset) => (little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset));

        if (u16(2) !== 42) { // Magic number
            return false;
        }

        // Read a list of SHORT (3) or LONG (4) values of one IFD entry
        const readNumbers = (entry) => {
            if (!entry || (entry.type !== 3 && entry.type !== 4) || entry.count < 1) {
                return null;
            }
            const size = entry.type === 3 ? 2 : 4;
            const total = size * entry.count;
            let offset = entry.valuePos; // Small values are stored inside the entry itself
            if (total > 4) {
                offset = u32(entry.valuePos); // Otherwise the entry holds an offset
                if (offset + total > length) {
                    return null;
                }
            }
            const values = [];
            for (let i = 0; i < entry.count; i++) {
                values.push(size === 2 ? u16(offset + i * 2) : u32(offset + i * 4));
            }
            return values;
        };

        let ifd = u32(4); // Offset of the first IFD
        const seen = new Set(); // Protects against loops
        while (ifd !== 0) {
            if (ifd < 8 || ifd + 2 > length || seen.has(ifd)) {
                return false;
            }
            seen.add(ifd);

            const count = u16(ifd);
            const next = ifd + 2 + count * 12; // Position of "next IFD" offset
            if (count === 0 || next + 4 > length) {
                return false;
            }

            const tags = new Map();
            for (let i = 0; i < count; i++) {
                const pos = ifd + 2 + i * 12;
                tags.set(u16(pos), { type: u16(pos + 2), count: u32(pos + 4), valuePos: pos + 8 });
            }

            const width = readNumbers(tags.get(256)); // ImageWidth
            const height = readNumbers(tags.get(257)); // ImageLength
            if (!width || !height || !FileTypeValidator.isValidSize(width[0], height[0])) {
                return false;
            }

            // Pixel data is stored in strips (273/279) or tiles (324/325)
            const useTiles = tags.has(324);
            const offsets = readNumbers(tags.get(useTiles ? 324 : 273));
            if (!offsets) {
                return false;
            }
            const counts = tags.has(useTiles ? 325 : 279) ? readNumbers(tags.get(useTiles ? 325 : 279)) : null;
            if (counts && counts.length !== offsets.length) {
                return false;
            }
            for (let i = 0; i < offsets.length; i++) {
                const end = offsets[i] + (counts ? counts[i] : 0);
                if (offsets[i] < 8 || end > length || (!counts && offsets[i] >= length)) {
                    return false;
                }
            }

            ifd = u32(next);
        }

        return seen.size > 0;
    }

    // ---------------------------------------------------------------------
    // BMP / DIB
    // ---------------------------------------------------------------------

    /**
     * Check a DIB (bitmap info header + palette + pixels).
     * @param {Buffer} buffer
     * @param {number} start where the DIB header begins (14 in a .bmp file, 0 in a .dib file)
     * @param {number|null} dataOffset absolute position of the pixels, or null to calculate it
     * @returns {boolean}
     */
    static isValidDib(buffer, start, dataOffset) {
        const length = buffer.length;
        if (start + 12 > length) {
            return false;
        }

        const headerSize = buffer.readUInt32LE(start);
        let width;
        let height;
        let planes;
        let bpp;
        let compression = 0;
        let colorsUsed = 0;

        if (headerSize === 12) { // BITMAPCOREHEADER (old format)
            width = buffer.readUInt16LE(start + 4);
            height = buffer.readUInt16LE(start + 6);
            planes = buffer.readUInt16LE(start + 8);
            bpp = buffer.readUInt16LE(start + 10);
        } else if ([40, 52, 56, 64, 108, 124].includes(headerSize)) { // INFOHEADER and newer
            if (start + headerSize > length) {
                return false;
            }
            width = buffer.readInt32LE(start + 4);
            height = Math.abs(buffer.readInt32LE(start + 8)); // Negative height = top-down bitmap
            planes = buffer.readUInt16LE(start + 12);
            bpp = buffer.readUInt16LE(start + 14);
            compression = buffer.readUInt32LE(start + 16);
            colorsUsed = buffer.readUInt32LE(start + 32);
        } else {
            return false;
        }

        if (!FileTypeValidator.isValidSize(width, height) || planes !== 1) {
            return false;
        }
        if (![1, 4, 8, 16, 24, 32].includes(bpp)) {
            return false;
        }
        // 0 = RGB, 1 = RLE8, 2 = RLE4, 3 = BITFIELDS, 6 = ALPHABITFIELDS
        if (![0, 1, 2, 3, 6].includes(compression)) {
            return false;
        }
        if ((compression === 1 && bpp !== 8) || (compression === 2 && bpp !== 4)
            || ((compression === 3 || compression === 6) && bpp !== 16 && bpp !== 32)) {
            return false;
        }

        // Palette size
        let paletteCount = colorsUsed;
        if (bpp <= 8) {
            paletteCount = colorsUsed || (1 << bpp);
            if (paletteCount > (1 << bpp)) {
                return false;
            }
        }
        const entrySize = headerSize === 12 ? 3 : 4;
        // Old 40-byte header stores color masks right after the header
        const masks = headerSize === 40 ? (compression === 3 ? 12 : compression === 6 ? 16 : 0) : 0;

        const minDataStart = start + headerSize + masks + paletteCount * entrySize;
        const pixelStart = dataOffset === null ? minDataStart : dataOffset;
        if (pixelStart < start + headerSize || pixelStart >= length) {
            return false;
        }

        // For uncompressed bitmaps the pixel data size is known, so check it
        if (compression === 0 || compression === 3 || compression === 6) {
            const rowSize = Math.floor((bpp * width + 31) / 32) * 4; // Rows are padded to 4 bytes
            if (pixelStart + rowSize * height > length) {
                return false;
            }
        }
        return true;
    }

    /**
     * Check BMP file header ("BM", file size, pixel offset) and the DIB inside.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidBmp(buffer) {
        if (buffer.length < 26 || buffer[0] !== 0x42 || buffer[1] !== 0x4d) {
            return false;
        }
        const fileSize = buffer.readUInt32LE(2);
        // Size in the header must match (some writers leave it as 0)
        if (fileSize !== 0 && fileSize !== buffer.length) {
            return false;
        }
        return FileTypeValidator.isValidDib(buffer, 14, buffer.readUInt32LE(10));
    }

    /**
     * A .dib file is a BMP without the 14-byte file header.
     * Some programs save a full BMP as .dib, so both are accepted.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidDibFile(buffer) {
        if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
            return FileTypeValidator.isValidBmp(buffer);
        }
        return FileTypeValidator.isValidDib(buffer, 0, null);
    }

    // ---------------------------------------------------------------------
    // WebP
    // ---------------------------------------------------------------------

    /**
     * Check RIFF/WEBP container and every chunk. The first chunk must be VP8, VP8L or VP8X,
     * and there must be image data (VP8, VP8L or an animation frame).
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidWebp(buffer) {
        const length = buffer.length;
        if (length < 20
            || buffer.toString('latin1', 0, 4) !== 'RIFF'
            || buffer.toString('latin1', 8, 12) !== 'WEBP') {
            return false;
        }
        // RIFF size counts everything after the first 8 bytes
        if (buffer.readUInt32LE(4) + 8 !== length) {
            return false;
        }

        let pos = 12;
        let isFirst = true;
        let hasImage = false;

        while (pos + 8 <= length) {
            const type = buffer.toString('latin1', pos, pos + 4);
            const size = buffer.readUInt32LE(pos + 4);
            const dataStart = pos + 8;
            const end = dataStart + size + (size & 1); // Chunks are padded to even size
            if (end > length) {
                return false;
            }

            if (isFirst && type !== 'VP8 ' && type !== 'VP8L' && type !== 'VP8X') {
                return false;
            }
            isFirst = false;

            if (type === 'VP8X') { // Extended header: canvas size
                if (size !== 10) {
                    return false;
                }
                const width = 1 + buffer.readUIntLE(dataStart + 4, 3);
                const height = 1 + buffer.readUIntLE(dataStart + 7, 3);
                if (!FileTypeValidator.isValidSize(width, height)) {
                    return false;
                }
            } else if (type === 'VP8 ') { // Lossy
                if (size < 10 || (buffer[dataStart] & 1) !== 0 // Must be a key frame
                    || buffer[dataStart + 3] !== 0x9d || buffer[dataStart + 4] !== 0x01 || buffer[dataStart + 5] !== 0x2a) {
                    return false;
                }
                const width = buffer.readUInt16LE(dataStart + 6) & 0x3fff;
                const height = buffer.readUInt16LE(dataStart + 8) & 0x3fff;
                if (!FileTypeValidator.isValidSize(width, height)) {
                    return false;
                }
                hasImage = true;
            } else if (type === 'VP8L') { // Lossless
                if (size < 5 || buffer[dataStart] !== 0x2f) {
                    return false;
                }
                const bits = buffer.readUInt32LE(dataStart + 1);
                const width = (bits & 0x3fff) + 1;
                const height = ((bits >>> 14) & 0x3fff) + 1;
                if (!FileTypeValidator.isValidSize(width, height) || (bits >>> 29) !== 0) { // Version must be 0
                    return false;
                }
                hasImage = true;
            } else if (type === 'ANMF') { // Animation frame
                hasImage = true;
            }

            pos = end;
        }

        return hasImage && pos === length;
    }

    // ---------------------------------------------------------------------
    // HEIC / HEIF
    // ---------------------------------------------------------------------

    /**
     * Split an ISO-BMFF range into boxes. Every box must fit exactly inside the range.
     * @param {Buffer} buffer
     * @param {number} start
     * @param {number} end
     * @returns {{type: string, dataStart: number, end: number}[]|null} null if malformed
     */
    static readIsoBoxes(buffer, start, end) {
        const boxes = [];
        let pos = start;
        while (pos < end) {
            if (pos + 8 > end) {
                return null;
            }
            const type = buffer.toString('latin1', pos + 4, pos + 8);
            let size = buffer.readUInt32BE(pos);
            let dataStart = pos + 8;
            if (size === 1) { // 64-bit size follows the type
                if (pos + 16 > end) {
                    return null;
                }
                const largeSize = buffer.readBigUInt64BE(pos + 8);
                if (largeSize > BigInt(end - pos)) {
                    return null;
                }
                size = Number(largeSize);
                dataStart = pos + 16;
            } else if (size === 0) { // Box extends to the end of the range
                size = end - pos;
            }
            const boxEnd = pos + size;
            if (boxEnd < dataStart || boxEnd > end) {
                return null;
            }
            boxes.push({ type, dataStart, end: boxEnd });
            pos = boxEnd;
        }
        return boxes;
    }

    /**
     * Check ftyp contains a HEIF image brand.
     * @param {Buffer} buffer
     * @param {{dataStart: number, end: number}} ftyp
     * @returns {boolean}
     */
    static hasHeifBrand(buffer, ftyp) {
        const size = ftyp.end - ftyp.dataStart;
        // major_brand(4) + minor_version(4) + compatible_brands(4 * n)
        if (size < 8 || size % 4 !== 0) {
            return false;
        }
        const brands = [buffer.toString('latin1', ftyp.dataStart, ftyp.dataStart + 4)];
        for (let pos = ftyp.dataStart + 8; pos < ftyp.end; pos += 4) {
            brands.push(buffer.toString('latin1', pos, pos + 4));
        }
        return brands.some(brand => HEIF_BRANDS.has(brand));
    }

    /**
     * Check every ispe (image spatial extents) property inside meta/iprp/ipco. At least one is required.
     * @param {Buffer} buffer
     * @param {{type: string, dataStart: number, end: number}[]} metaChildren
     * @returns {boolean}
     */
    static hasValidHeifExtents(buffer, metaChildren) {
        const iprp = metaChildren.find(box => box.type === 'iprp');
        const iprpChildren = iprp && FileTypeValidator.readIsoBoxes(buffer, iprp.dataStart, iprp.end);
        const ipco = iprpChildren && iprpChildren.find(box => box.type === 'ipco');
        const properties = ipco && FileTypeValidator.readIsoBoxes(buffer, ipco.dataStart, ipco.end);
        const extents = properties ? properties.filter(box => box.type === 'ispe') : [];
        // version/flags(4) + width(4) + height(4)
        return extents.length > 0 && extents.every(box => box.end - box.dataStart === 12
            && FileTypeValidator.isValidSize(buffer.readUInt32BE(box.dataStart + 4), buffer.readUInt32BE(box.dataStart + 8)));
    }

    /**
     * Check HEIF container: ftyp first with a HEIF brand, one meta box with a 'pict' handler,
     * an item location box and valid image sizes.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidHeif(buffer) {
        const topBoxes = FileTypeValidator.readIsoBoxes(buffer, 0, buffer.length);
        if (!topBoxes || topBoxes.length < 2 || topBoxes[0].type !== 'ftyp'
            || !FileTypeValidator.hasHeifBrand(buffer, topBoxes[0])) {
            return false;
        }

        const metas = topBoxes.filter(box => box.type === 'meta');
        // meta is a FullBox: skip version/flags(4)
        if (metas.length !== 1 || metas[0].end - metas[0].dataStart < 4) {
            return false;
        }
        const metaChildren = FileTypeValidator.readIsoBoxes(buffer, metas[0].dataStart + 4, metas[0].end);
        if (!metaChildren) {
            return false;
        }

        // hdlr: version/flags(4) + pre_defined(4) + handler_type(4)
        const hdlr = metaChildren.find(box => box.type === 'hdlr');
        if (!hdlr || hdlr.end - hdlr.dataStart < 12
            || buffer.toString('latin1', hdlr.dataStart + 8, hdlr.dataStart + 12) !== 'pict') {
            return false;
        }

        return metaChildren.some(box => box.type === 'iloc')
            && FileTypeValidator.hasValidHeifExtents(buffer, metaChildren);
    }

    // ---------------------------------------------------------------------
    // ICO
    // ---------------------------------------------------------------------

    /**
     * Check ICO header, the directory, and that each image (PNG or DIB) stays inside the file.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidIco(buffer) {
        const length = buffer.length;
        if (length < 22) {
            return false;
        }
        // Reserved = 0, type = 1 (icon; 2 would be a cursor)
        if (buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
            return false;
        }
        const count = buffer.readUInt16LE(4);
        const dirEnd = 6 + count * 16;
        if (count < 1 || dirEnd > length) {
            return false;
        }

        for (let i = 0; i < count; i++) {
            const entry = 6 + i * 16;
            const planes = buffer.readUInt16LE(entry + 4);
            const size = buffer.readUInt32LE(entry + 8);
            const offset = buffer.readUInt32LE(entry + 12);
            if (planes > 1 || size === 0 || offset < dirEnd || offset + size > length) {
                return false;
            }

            const image = buffer.subarray(offset, offset + size);
            if (image.length >= 8 && image.readUInt32BE(0) === 0x89504e47) {
                // PNG image inside the icon
                if (!FileTypeValidator.isValidPng(image)) {
                    return false;
                }
            } else {
                // DIB image inside the icon (no file header; height includes the AND mask)
                if (image.length < 40 || image.readUInt32LE(0) !== 40
                    || image.readInt32LE(4) <= 0 || image.readInt32LE(8) === 0
                    || image.readUInt16LE(12) !== 1
                    || ![1, 4, 8, 16, 24, 32].includes(image.readUInt16LE(14))) {
                    return false;
                }
            }
        }
        return true;
    }

    // ---------------------------------------------------------------------
    // SVG / SVGZ
    // ---------------------------------------------------------------------

    /**
     * Move past the XML declaration, comments, processing instructions and DOCTYPE.
     * (Done without regex to stay fast on hostile input.)
     * @param {string} text
     * @returns {number} position of the first real element, or -1 if broken
     */
    static skipSvgProlog(text) {
        let pos = 0;
        while (pos < text.length) {
            if (/\s/.test(text[pos])) {
                pos++;
            } else if (text.startsWith('<?', pos)) {
                const end = text.indexOf('?>', pos + 2);
                if (end === -1) {
                    return -1;
                }
                pos = end + 2;
            } else if (text.startsWith('<!--', pos)) {
                const end = text.indexOf('-->', pos + 4);
                if (end === -1) {
                    return -1;
                }
                pos = end + 3;
            } else if (text.startsWith('<!DOCTYPE', pos)) {
                let i = pos + 9;
                let inSubset = false; // Inside [ ... ] internal subset
                for (; i < text.length; i++) {
                    const c = text[i];
                    if (c === '[') {
                        inSubset = true;
                    } else if (c === ']') {
                        inSubset = false;
                    } else if (c === '>' && !inSubset) {
                        break;
                    }
                }
                if (i >= text.length) {
                    return -1;
                }
                pos = i + 1;
            } else {
                break;
            }
        }
        return pos;
    }

    /**
     * Check that text is an SVG document: the root element is <svg> and it is closed.
     * @param {string} text
     * @returns {boolean}
     */
    static isValidSvgText(text) {
        if (text.includes('\0')) {
            return false; // Binary data, not text
        }
        const start = FileTypeValidator.skipSvgProlog(text.replace(/^\uFEFF/, ''));
        if (start === -1) {
            return false;
        }

        const body = text.replace(/^\uFEFF/, '').slice(start).trimEnd();
        // Root must be <svg> followed by a space, ">" or "/"
        if (!/^<svg[\s>/]/.test(body.slice(0, 6))) {
            return false;
        }
        // Must end with </svg>, or be a single self-closing <svg ... />
        return body.endsWith('</svg>')
            || (body.endsWith('/>') && body.indexOf('>') === body.length - 1);
    }

    /**
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidSvg(buffer) {
        // UTF-16 LE files start with FF FE, everything else is read as UTF-8
        const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf16le' : 'utf8';
        return FileTypeValidator.isValidSvgText(buffer.toString(encoding));
    }

    /**
     * SVGZ is a gzip-compressed SVG.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidSvgz(buffer) {
        // gzip header: 1F 8B, method 08 (deflate)
        if (buffer.length < 18 || buffer[0] !== 0x1f || buffer[1] !== 0x8b || buffer[2] !== 0x08) {
            return false;
        }
        // Throws if the data is broken or bigger than the limit; matchesExtension catches it
        const svg = zlib.gunzipSync(buffer, { maxOutputLength: MAX_SVG_BYTES });
        return FileTypeValidator.isValidSvg(svg);
    }

    // ---------------------------------------------------------------------
    // XBM
    // ---------------------------------------------------------------------

    /**
     * Remove C-style comments from text.
     * @param {string} text
     * @returns {string|null} null if a comment is never closed
     */
    static stripCComments(text) {
        let out = '';
        let pos = 0;
        while (true) {
            const open = text.indexOf('/*', pos);
            if (open === -1) {
                return out + text.slice(pos);
            }
            const close = text.indexOf('*/', open + 2);
            if (close === -1) {
                return null;
            }
            out += text.slice(pos, open) + ' ';
            pos = close + 2;
        }
    }

    /**
     * XBM is C source text:
     *   #define name_width 16
     *   #define name_height 16
     *   static unsigned char name_bits[] = { 0xff, 0x00, ... };
     * Checks both defines and that the number of bytes matches width x height.
     * @param {Buffer} buffer
     * @returns {boolean}
     */
    static isValidXbm(buffer) {
        const raw = buffer.toString('latin1');
        if (raw.includes('\0')) {
            return false;
        }
        const text = FileTypeValidator.stripCComments(raw);
        if (text === null) {
            return false;
        }

        const widthMatch = /^[ \t]*#[ \t]*define[ \t]+\w+_width[ \t]+(\d+)[ \t\r]*$/m.exec(text);
        const heightMatch = /^[ \t]*#[ \t]*define[ \t]+\w+_height[ \t]+(\d+)[ \t\r]*$/m.exec(text);
        if (!widthMatch || !heightMatch) {
            return false;
        }
        const width = Number(widthMatch[1]);
        const height = Number(heightMatch[1]);
        if (!FileTypeValidator.isValidSize(width, height)) {
            return false;
        }

        // "char" = X11 format (8-bit values), "short" = X10 format (16-bit values)
        const bitsMatch = /static\s+(?:unsigned\s+)?(char|short)\s+\w+_bits\s*\[\s*\]\s*=\s*\{([^}]*)\}\s*;?/.exec(text);
        if (!bitsMatch) {
            return false;
        }
        const isShort = bitsMatch[1] === 'short';
        const maxValue = isShort ? 0xffff : 0xff;
        const expected = Math.ceil(width / (isShort ? 16 : 8)) * height;

        const tokens = bitsMatch[2].split(',').map((t) => t.trim()).filter((t) => t !== '');
        if (tokens.length !== expected) {
            return false;
        }
        return tokens.every((token) => /^(?:0[xX][0-9a-fA-F]{1,4}|\d{1,5})$/.test(token)
            && Number(token) <= maxValue);
    }
}

module.exports = FileTypeValidator;