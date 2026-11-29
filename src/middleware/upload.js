const multer = require('multer');
const path = require('path');
const fs = require('fs');
const {
    validatePdfBuffer,
    validateFileSignature,
    generateSafeFilename
} = require('../utils/fileSanitizer');

// Ensure upload directory exists
const uploadDir = path.join(__dirname, '../../public/uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_MIME_BY_EXT = {
    '.jpg': ['image/jpeg', 'image/pjpeg'],
    '.jpeg': ['image/jpeg', 'image/pjpeg'],
    '.png': ['image/png'],
    '.gif': ['image/gif'],
    '.webp': ['image/webp'],
    '.pdf': ['application/pdf', 'application/x-pdf'],
    '.doc': ['application/msword'],
    '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document']
};

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_PDF_SIZE_BYTES = 15 * 1024 * 1024;  // 15MB

// Storage Engine for general uploads
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, generateSafeFilename('file', ext));
    }
});

// Check File Type using explicit extension -> MIME mapping
function checkFileType(file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedMimes = ALLOWED_MIME_BY_EXT[ext];

    if (allowedMimes && allowedMimes.includes(file.mimetype)) {
        return cb(null, true);
    }
    cb(new Error('Unsupported file type. Allowed: JPG, PNG, GIF, WebP, PDF, DOC, DOCX.'));
}

// General upload middleware (backwards-compatible export)
const upload = multer({
    storage: storage,
    limits: { fileSize: MAX_FILE_SIZE_BYTES },
    fileFilter: function (req, file, cb) {
        checkFileType(file, cb);
    }
});

// Strict PDF-only memory upload (validated & sanitized before writing to disk)
const pdfMemoryUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_PDF_SIZE_BYTES,
        files: 1
    },
    fileFilter: function (req, file, cb) {
        const ext = path.extname(file.originalname).toLowerCase();
        const allowedPdfMimes = ALLOWED_MIME_BY_EXT['.pdf'];
        if (ext === '.pdf' && allowedPdfMimes.includes(file.mimetype)) {
            return cb(null, true);
        }
        cb(new Error('Only valid PDF files (.pdf) are allowed.'));
    }
});

/**
 * Express middleware that handles PDF upload, runs magic-byte + active-content
 * security sanitization, and writes the sanitized file to public/uploads.
 * Responds with JSON errors on failure (for AJAX/API endpoints).
 */
function handlePdfUploadJson(req, res, next) {
    pdfMemoryUpload.single('pdf')(req, res, async (err) => {
        if (err) {
            const message = err.code === 'LIMIT_FILE_SIZE'
                ? 'PDF file size exceeds the 15MB limit.'
                : (err.message || 'Invalid PDF upload.');
            return res.status(400).json({ success: false, error: message });
        }

        if (!req.file) {
            return res.status(400).json({ success: false, error: 'Please select a PDF file to upload.' });
        }

        const check = validatePdfBuffer(req.file.buffer, req.file.originalname);
        if (!check.valid) {
            return res.status(400).json({ success: false, error: check.error });
        }

        try {
            const safeName = generateSafeFilename('pdf', '.pdf');
            const targetPath = path.join(uploadDir, safeName);
            await fs.promises.writeFile(targetPath, req.file.buffer, { mode: 0o644 });

            req.savedPdf = {
                filename: safeName,
                url: `/uploads/${safeName}`,
                size: req.file.size,
                originalname: path.basename(req.file.originalname)
            };
            next();
        } catch (writeErr) {
            console.error('Error saving sanitized PDF:', writeErr);
            return res.status(500).json({ success: false, error: 'Failed to store uploaded PDF.' });
        }
    });
}

/**
 * Express middleware to validate magic bytes & PDF safety for disk-stored uploads
 * (e.g., public /apply or form uploads). Deletes invalid files immediately.
 */
async function sanitizeDiskUpload(req, res, next) {
    const filesToCheck = [];
    if (req.file) filesToCheck.push(req.file);
    if (req.files) {
        if (Array.isArray(req.files)) {
            filesToCheck.push(...req.files);
        } else {
            Object.values(req.files).forEach(arr => filesToCheck.push(...arr));
        }
    }

    if (filesToCheck.length === 0) return next();

    try {
        for (const f of filesToCheck) {
            const ext = path.extname(f.filename || f.originalname).toLowerCase();
            const buf = await fs.promises.readFile(f.path);
            const result = validateFileSignature(buf, ext);
            if (!result.valid) {
                // Remove all uploaded files in this request
                for (const cleanupFile of filesToCheck) {
                    if (cleanupFile.path && fs.existsSync(cleanupFile.path)) {
                        await fs.promises.unlink(cleanupFile.path).catch(() => {});
                    }
                }
                return res.status(400).send(result.error || 'Uploaded file failed security validation.');
            }
        }
        next();
    } catch (err) {
        console.error('Disk upload sanitization error:', err);
        return res.status(500).send('Error validating uploaded file.');
    }
}

/**
 * Express middleware for dynamic custom forms (/forms/:id/submit) that may contain
 * one or more PDF upload fields. Uses memoryStorage so untrusted files are never
 * written to disk before passing PDF signature and active-content sanitization.
 * On validation failure, sets req.uploadError so the controller can render a friendly error.
 */
function handleFormPdfUploads(req, res, next) {
    const formUpload = pdfMemoryUpload.any();
    formUpload(req, res, async (err) => {
        if (err) {
            req.uploadError = err.code === 'LIMIT_FILE_SIZE'
                ? 'Uploaded PDF exceeds the 15MB size limit.'
                : (err.message || 'Invalid PDF upload.');
            return next();
        }

        if (!req.files || req.files.length === 0) {
            return next();
        }

        try {
            const validated = [];
            for (const file of req.files) {
                const check = validatePdfBuffer(file.buffer, file.originalname);
                if (!check.valid) {
                    req.uploadError = check.error;
                    return next();
                }
                validated.push(file);
            }

            if (!req.body) req.body = {};
            for (const file of validated) {
                const safeName = generateSafeFilename('form-pdf', '.pdf');
                const targetPath = path.join(uploadDir, safeName);
                await fs.promises.writeFile(targetPath, file.buffer, { mode: 0o644 });
                req.body[file.fieldname] = `/uploads/${safeName}`;
            }

            next();
        } catch (writeErr) {
            console.error('Error saving sanitized form PDF:', writeErr);
            req.uploadError = 'Failed to store uploaded PDF.';
            next();
        }
    });
}

upload.uploadDir = uploadDir;
upload.handlePdfUploadJson = handlePdfUploadJson;
upload.handleFormPdfUploads = handleFormPdfUploads;
upload.sanitizeDiskUpload = sanitizeDiskUpload;
upload.pdfMemoryUpload = pdfMemoryUpload;

module.exports = upload;
