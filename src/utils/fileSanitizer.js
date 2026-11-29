const crypto = require('crypto');
const path = require('path');

/**
 * Dangerous PDF dictionary tokens / active content markers.
 * Matched as PDF Name objects (e.g., /JavaScript, /OpenAction) followed by a PDF delimiter or whitespace.
 */
const DANGEROUS_PDF_TOKENS_REGEX =
    /\/(?:JavaScript|JS|OpenAction|AA|Launch|SubmitForm|ImportData|RichMedia|EmbeddedFile|XFA)(?=[\s\/\[\(<>{}%]|$)/;

const PDF_MAGIC_REGEX = /^%PDF-(?:1\.[0-7]|2\.0)/;

/**
 * Validate and inspect a PDF buffer for structural integrity and dangerous active content.
 * @param {Buffer} buffer
 * @param {string} originalname
 * @returns {{ valid: boolean, error?: string }}
 */
function validatePdfBuffer(buffer, originalname = '') {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { valid: false, error: 'Uploaded PDF file is empty.' };
    }

    const ext = path.extname(originalname).toLowerCase();
    if (originalname && ext !== '.pdf') {
        return { valid: false, error: 'Only .pdf file extensions are allowed.' };
    }

    // Check magic bytes at offset 0 to prevent polyglot files (e.g. HTML/GIF+PDF)
    const header = buffer.subarray(0, 16).toString('latin1');
    if (!PDF_MAGIC_REGEX.test(header)) {
        return { valid: false, error: 'Invalid PDF signature. File is not a genuine PDF document.' };
    }

    // Check for %%EOF marker near the end of the file
    const tailStart = Math.max(0, buffer.length - 2048);
    const tail = buffer.subarray(tailStart).toString('latin1');
    if (!tail.includes('%%EOF')) {
        return { valid: false, error: 'Corrupted or truncated PDF file (missing %%EOF marker).' };
    }

    // Scan for dangerous active content / scripts / auto-actions
    const content = buffer.toString('latin1');
    const match = content.match(DANGEROUS_PDF_TOKENS_REGEX);
    if (match) {
        return {
            valid: false,
            error: `PDF rejected by security sanitizer: potentially unsafe active content detected (${match[0]}).`
        };
    }

    return { valid: true };
}

/**
 * Validate magic bytes for common uploaded file types (images, PDF, doc/docx).
 * @param {Buffer} buffer
 * @param {string} ext Lowercase extension including dot (e.g., '.pdf', '.png')
 * @returns {{ valid: boolean, error?: string }}
 */
function validateFileSignature(buffer, ext) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
        return { valid: false, error: 'Uploaded file is empty or too small.' };
    }

    if (ext === '.pdf') {
        return validatePdfBuffer(buffer, `file${ext}`);
    }

    if (ext === '.jpg' || ext === '.jpeg') {
        if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
            return { valid: true };
        }
        return { valid: false, error: 'Invalid JPEG file signature.' };
    }

    if (ext === '.png') {
        if (
            buffer[0] === 0x89 &&
            buffer[1] === 0x50 &&
            buffer[2] === 0x4e &&
            buffer[3] === 0x47
        ) {
            return { valid: true };
        }
        return { valid: false, error: 'Invalid PNG file signature.' };
    }

    if (ext === '.gif') {
        const sig = buffer.subarray(0, 4).toString('ascii');
        if (sig === 'GIF8') {
            return { valid: true };
        }
        return { valid: false, error: 'Invalid GIF file signature.' };
    }

    if (ext === '.webp') {
        if (
            buffer.length >= 12 &&
            buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
            buffer.subarray(8, 12).toString('ascii') === 'WEBP'
        ) {
            return { valid: true };
        }
        return { valid: false, error: 'Invalid WebP file signature.' };
    }

    if (ext === '.docx') {
        // ZIP header PK\x03\x04
        if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
            return { valid: true };
        }
        return { valid: false, error: 'Invalid DOCX file signature.' };
    }

    if (ext === '.doc') {
        // OLE2 Compound Document header
        if (buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) {
            return { valid: true };
        }
        return { valid: false, error: 'Invalid DOC file signature.' };
    }

    return { valid: false, error: 'Unsupported file type.' };
}

/**
 * Generate a safe, unpredictable filename with a fixed extension.
 * Never incorporates user-supplied filename characters.
 * @param {string} prefix
 * @param {string} ext
 * @returns {string}
 */
function generateSafeFilename(prefix = 'file', ext = '.pdf') {
    const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, '') || 'file';
    const safeExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return `${safePrefix}-${Date.now()}-${crypto.randomBytes(12).toString('hex')}${safeExt}`;
}

/**
 * Validate a stored filename for safe filesystem operations (prevents path traversal).
 * @param {string} filename
 * @returns {string|null}
 */
function sanitizeStoredFilename(filename) {
    if (!filename || typeof filename !== 'string') return null;
    const base = path.basename(filename);
    if (base !== filename || base.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(base)) {
        return null;
    }
    return base;
}

/**
 * Sanitize a user-provided file_url to allow only http(s) URLs or local /uploads/ paths.
 * Blocks javascript:, data:, vbscript:, and path traversal.
 * @param {string} url
 * @returns {string}
 */
function sanitizeFileUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (!trimmed) return '';

    if (trimmed.startsWith('/uploads/')) {
        const cleanPath = trimmed.split('?')[0].split('#')[0];
        if (cleanPath.includes('..') || cleanPath.includes('\\')) {
            return '';
        }
        return trimmed;
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            return trimmed;
        }
    } catch {
        return '';
    }

    return '';
}

module.exports = {
    validatePdfBuffer,
    validateFileSignature,
    generateSafeFilename,
    sanitizeStoredFilename,
    sanitizeFileUrl
};
