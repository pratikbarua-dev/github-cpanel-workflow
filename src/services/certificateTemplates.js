/**
 * Word (.docx) certificate templates.
 *
 * A template is an ordinary Word document containing placeholders such as
 * {{name}}, {{designation}} or {{date}}. Three placeholders are filled in by
 * the system and never asked for in the form:
 *   {{qr}}          the verification QR code (image)
 *   {{code}}        the verification code
 *   {{verify_url}}  the full verification link
 * Every other placeholder becomes a text field in the "Issue certificate" form.
 *
 * Only plain {{field_name}} placeholders are allowed: docx-templates can run
 * JavaScript inside {{ }}, so anything else is rejected at upload time.
 */
const fs = require('fs');
const path = require('path');
// Loaded on first use so the website still starts if `npm install` has not been run yet
function lib(name) {
    try { return require(name); } catch (e) {
        throw new Error(`Certificate generation is unavailable: the "${name}" package is missing. Run npm install on the server.`);
    }
}
const docxTemplates = () => lib('docx-templates');

let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { /* reported by callers */ }

const STORAGE_ROOT = path.join(__dirname, '../../storage/certificates');
const DIRS = {
    templates: path.join(STORAGE_ROOT, 'templates'),
    generated: path.join(STORAGE_ROOT, 'generated'),
    pdfs: path.join(STORAGE_ROOT, 'pdfs')
};
const BUILTIN_DIR = path.join(__dirname, '../certificate-templates');
for (const dir of Object.values(DIRS)) fs.mkdirSync(dir, { recursive: true });

const DELIM = ['{{', '}}'];
// Second-pass delimiters: characters nobody types, stripped from user input.
const DELIM2 = ['\u27E6', '\u27E7']; // ⟦ ⟧
const SYSTEM_FIELDS = ['qr', 'code', 'verify_url'];
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const QR_SIZE_CM = 2.2;

// Friendly labels/hints for common placeholder names; others are humanized.
const KNOWN_FIELDS = {
    name: { label: 'Recipient name', hint: 'Exactly as it should appear on the certificate' },
    ref: { label: 'Reference no.', hint: 'Your own reference, any format, e.g. MoRPH/BRAC-3136/CERT/001' },
    date: { label: 'Date', hint: 'As printed, e.g. 22 December 2026' },
    designation: { label: 'Designation / role', hint: 'e.g. Research Fellow' },
    project: { label: 'Project', hint: 'Follows "on the …" in the sentence', multiline: true },
    period: { label: 'Period', hint: 'e.g. in December 2026 / from 1 to 20 December 2026' },
    affiliation: { label: 'Affiliation', hint: 'One item per line, e.g. Student / Department / University / City', multiline: true },
    role: { label: 'Role', hint: 'e.g. Research Assistant' },
    funder: { label: 'Funded by', hint: 'e.g. BRAC' }
};

function humanize(key) {
    const s = key.replace(/_/g, ' ').trim();
    return s.charAt(0).toUpperCase() + s.slice(1);
}

function describeField(key) {
    const known = KNOWN_FIELDS[key] || {};
    return { key, label: known.label || humanize(key), hint: known.hint || '', multiline: !!known.multiline };
}

function templatePath(filename) {
    if (filename.startsWith('builtin:')) return path.join(BUILTIN_DIR, path.basename(filename.slice(8)));
    return path.join(DIRS.templates, path.basename(filename));
}

/**
 * Inspect an uploaded template. Returns { fields, hasQr, hasCode, errors }.
 */
async function analyzeTemplate(buffer) {
    if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4B) {
        return { fields: [], hasQr: false, hasCode: false, errors: ['This is not a valid .docx file.'] };
    }
    let commands;
    try {
        commands = await docxTemplates().listCommands(buffer, DELIM);
    } catch (err) {
        return { fields: [], hasQr: false, hasCode: false, errors: [`Could not read the template: ${err.message}`] };
    }
    const errors = [];
    const keys = [];
    for (const cmd of commands) {
        const code = String(cmd.code || '').trim();
        if (cmd.type !== 'INS' || !FIELD_NAME.test(code)) {
            errors.push(`Unsupported placeholder "{{${cmd.type === 'INS' ? code : String(cmd.raw || code).trim()}}}". Use simple names like {{name}} or {{project_title}} (letters, digits and _ only).`);
            continue;
        }
        if (!keys.includes(code)) keys.push(code);
    }
    return {
        fields: keys.filter(k => !SYSTEM_FIELDS.includes(k)).map(describeField),
        hasQr: keys.includes('qr'),
        hasCode: keys.includes('code'),
        errors
    };
}

/**
 * docx-templates writes line breaks inside the text element (<w:t>A<w:br/>B</w:t>),
 * which Word may reject and which picks up stray indentation on re-rendering.
 * Move each break out to where Word expects it: </w:t><w:br/><w:t>.
 */
async function fixLineBreaks(buffer) {
    const zip = await lib('jszip').loadAsync(buffer);
    const parts = Object.keys(zip.files).filter(n => /^word\/(document|header\d*|footer\d*)\.xml$/.test(n));
    let changed = false;
    for (const name of parts) {
        const xml = await zip.file(name).async('string');
        const fixed = xml.replace(/<w:t(\s[^>]*)?>((?:(?!<\/w:t>)[\s\S])*?<w:br\s*\/>[\s\S]*?)<\/w:t>/g, (m, attrs, inner) => {
            const pieces = inner.split(/\s*<w:br\s*\/>/).map(t => t.replace(/^\n\s*/, ''));
            return pieces.map(t => `<w:t xml:space="preserve">${t}</w:t>`).join('<w:br/>');
        });
        if (fixed !== xml) { zip.file(name, fixed); changed = true; }
    }
    return changed ? zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : buffer;
}

function cleanValue(v) {
    return String(v == null ? '' : v).replace(/[\u27E6\u27E7]/g, '').trim();
}

/**
 * Fill a template. values: { fieldKey: text }. Returns a Buffer (.docx).
 */
async function renderCertificate(templateBuffer, values, { code, verifyUrl }) {
    const { fields, hasQr, errors } = await analyzeTemplate(templateBuffer);
    if (errors.length) throw new Error(errors.join(' '));

    const data = {};
    for (const f of fields) data[f.key] = cleanValue(values[f.key]);
    data.code = cleanValue(code);
    data.verify_url = cleanValue(verifyUrl);
    // Pass 1 inserts the QR as a second-pass command; user text cannot contain ⟦ ⟧.
    data.qr = `${DELIM2[0]}IMAGE qr()${DELIM2[1]}`;

    let out = await docxTemplates().createReport({
        template: templateBuffer,
        data,
        cmdDelimiter: DELIM,
        processLineBreaks: true,
        rejectNullish: false
    });

    if (hasQr) {
        if (!QRCode) throw new Error('QR generation unavailable: run npm install on the server.');
        const png = await QRCode.toBuffer(verifyUrl, { errorCorrectionLevel: 'M', margin: 1, width: 600 });
        out = await docxTemplates().createReport({
            template: out,
            data: {},
            cmdDelimiter: DELIM2,
            additionalJsContext: {
                qr: () => ({ width: QR_SIZE_CM, height: QR_SIZE_CM, data: png, extension: '.png' })
            }
        });
    }
    return fixLineBreaks(Buffer.from(out));
}

module.exports = {
    DIRS,
    SYSTEM_FIELDS,
    analyzeTemplate,
    renderCertificate,
    templatePath,
    describeField
};
