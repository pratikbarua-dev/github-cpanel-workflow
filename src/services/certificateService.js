/**
 * Certificates & certificate templates: the business rules shared by the
 * admin panel, the MCP connector and the REST API.
 *
 * Errors meant for the user are thrown as CertificateError (with an HTTP-ish status).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');
const { Certificate, CertificateTemplate } = require('../models');
const logger = require('../config/logger');
const { validatePdfBuffer } = require('../utils/fileSanitizer');
const tpl = require('./certificateTemplates');

class CertificateError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

// Unambiguous alphabet (no 0/O, 1/I/L) so codes are easy to type from paper
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_PATTERN = /^[A-Z0-9-]{4,64}$/;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024;
const BUILTIN_TEMPLATES = [
    { filename: 'builtin:experience.docx', name: 'Experience Certificate', certificate_type: 'Certificate of Experience',
      description: 'Role, project and period, with signature and QR code. Matches the Research Fellow certificate.' },
    { filename: 'builtin:research-grant.docx', name: 'Research Grant Recognition', certificate_type: 'Certificate of Recognition',
      description: 'MoRPH Research Grant: name, affiliation (one line per row), role, project and funder.' }
];

// ---------- small helpers ----------

function generateCode() {
    const bytes = crypto.randomBytes(10);
    let out = '';
    for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
    return `MORPH-${out.slice(0, 5)}-${out.slice(5)}`;
}
const normalizeCode = (raw) => String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
const normalizeText = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9\u0980-\u09FF]+/g, ' ').trim();
const parseJson = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; } };
const safeFilePart = (s) => String(s || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'certificate';
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const verifyUrl = (baseUrl, code) => `${String(baseUrl || '').replace(/\/+$/, '')}/verify/${encodeURIComponent(code)}`;

function removeFile(dir, filename) {
    if (!filename) return;
    fs.promises.unlink(path.join(dir, path.basename(filename))).catch(() => {});
}

function dataToValues(data) {
    const values = {};
    for (const d of data) values[d.key] = d.value;
    return values;
}

// ---------- templates ----------

async function ensureBuiltinTemplates() {
    for (const b of BUILTIN_TEMPLATES) {
        const existing = await CertificateTemplate.findOne({ where: { filename: b.filename } });
        // Re-read a built-in whose fields are missing (e.g. first read happened before npm install)
        if (existing && parseJson(existing.fields, []).length) continue;
        const buffer = await fs.promises.readFile(tpl.templatePath(b.filename));
        const info = await tpl.analyzeTemplate(buffer);
        if (info.errors.length || !info.fields.length) {
            logger.error(`Built-in certificate template ${b.filename} could not be read: ${info.errors.join(' ')}`);
            continue; // try again on the next request
        }
        if (existing) await existing.update({ fields: JSON.stringify(info.fields) });
        else await CertificateTemplate.create({ ...b, original_name: path.basename(b.filename.slice(8)), fields: JSON.stringify(info.fields), is_active: true });
    }
}

function serializeTemplate(t, issuedCount) {
    return {
        id: t.id,
        name: t.name,
        certificate_type: t.certificate_type,
        description: t.description,
        is_active: !!t.is_active,
        builtin: t.filename.startsWith('builtin:'),
        file_name: t.original_name,
        fields: parseJson(t.fields, []),
        ...(issuedCount !== undefined ? { certificates_issued: issuedCount } : {}),
        updatedAt: t.updatedAt
    };
}

async function listTemplates({ includeInactive = true } = {}) {
    await ensureBuiltinTemplates();
    const where = includeInactive ? {} : { is_active: true };
    const templates = await CertificateTemplate.findAll({ where, order: [['is_active', 'DESC'], ['name', 'ASC']] });
    const out = [];
    for (const t of templates) out.push({ model: t, issued: await Certificate.count({ where: { template_id: t.id } }) });
    return out;
}

async function getTemplate(id) {
    await ensureBuiltinTemplates();
    const t = await CertificateTemplate.findByPk(id);
    if (!t) throw new CertificateError('Template not found.', 404);
    return t;
}

async function storeTemplateFile(buffer, originalName) {
    if (!buffer || !buffer.length) throw new CertificateError('Choose a .docx file to upload.');
    if (buffer.length > MAX_TEMPLATE_BYTES) throw new CertificateError('Template is larger than 10 MB.');
    if (path.extname(String(originalName || 'template.docx')).toLowerCase() !== '.docx') {
        throw new CertificateError('Upload a Word .docx file (not .doc or PDF).');
    }
    const info = await tpl.analyzeTemplate(buffer);
    if (info.errors.length) throw new CertificateError(info.errors.join(' '));
    const warnings = [];
    if (!info.hasQr) warnings.push('This template has no {{qr}} placeholder, so the certificate will not show a QR code.');
    if (!info.hasCode) warnings.push('This template has no {{code}} placeholder; consider printing the verification code under the QR.');
    if (!info.fields.some(f => f.key === 'name')) warnings.push('No {{name}} placeholder: the recipient name will be asked separately and not printed by the template.');
    const filename = `template-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.docx`;
    await fs.promises.writeFile(path.join(tpl.DIRS.templates, filename), buffer, { mode: 0o640 });
    return { filename, fields: info.fields, warnings };
}

async function createTemplate({ name, certificate_type, description, buffer, originalName }) {
    if (!str(name)) throw new CertificateError('Template name is required.');
    const stored = await storeTemplateFile(buffer, originalName);
    const template = await CertificateTemplate.create({
        name: str(name), certificate_type: str(certificate_type), description: str(description),
        filename: stored.filename, original_name: path.basename(String(originalName || 'template.docx')),
        fields: JSON.stringify(stored.fields), is_active: true
    });
    return { template, warnings: stored.warnings };
}

async function updateTemplate(id, { name, certificate_type, description, is_active, buffer, originalName }) {
    const template = await getTemplate(id);
    const updates = {};
    if (name !== undefined) {
        if (!str(name)) throw new CertificateError('Template name is required.');
        updates.name = str(name);
    }
    if (certificate_type !== undefined) updates.certificate_type = str(certificate_type);
    if (description !== undefined) updates.description = str(description);
    if (is_active !== undefined) updates.is_active = !!is_active;
    let warnings = [];
    if (buffer) {
        const stored = await storeTemplateFile(buffer, originalName);
        const old = template.filename;
        Object.assign(updates, { filename: stored.filename, original_name: path.basename(String(originalName || 'template.docx')), fields: JSON.stringify(stored.fields) });
        warnings = stored.warnings;
        if (!old.startsWith('builtin:')) removeFile(tpl.DIRS.templates, old);
    }
    await template.update(updates);
    return { template, warnings };
}

async function deleteTemplate(id) {
    const template = await getTemplate(id);
    const used = await Certificate.count({ where: { template_id: template.id } });
    if (used > 0) throw new CertificateError(`"${template.name}" was used for ${used} certificate(s). Deactivate it instead.`, 409);
    if (template.filename.startsWith('builtin:')) throw new CertificateError('Built-in templates cannot be deleted; deactivate it instead.', 409);
    removeFile(tpl.DIRS.templates, template.filename);
    await template.destroy();
    return true;
}

function templateFile(template) {
    const downloadName = `${template.name.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-') || 'template'}.docx`;
    return { path: tpl.templatePath(template.filename), downloadName };
}

// ---------- certificates ----------

function checkPdf(pdf) {
    if (!pdf || !pdf.buffer) return;
    if (pdf.buffer.length > MAX_PDF_BYTES) throw new CertificateError('PDF is larger than 15 MB.');
    if (path.extname(String(pdf.originalName || 'certificate.pdf')).toLowerCase() !== '.pdf') {
        throw new CertificateError('The signed certificate must be a .pdf file.');
    }
    const check = validatePdfBuffer(pdf.buffer, pdf.originalName || 'certificate.pdf');
    if (!check.valid) throw new CertificateError(check.error);
}

async function savePdf(cert, pdf) {
    const filename = `${safeFilePart(cert.code)}-${Date.now()}.pdf`;
    await fs.promises.writeFile(path.join(tpl.DIRS.pdfs, filename), pdf.buffer, { mode: 0o640 });
    return filename;
}

async function generateDocx(cert, template, baseUrl) {
    const buffer = await fs.promises.readFile(tpl.templatePath(template.filename));
    const out = await tpl.renderCertificate(buffer, dataToValues(parseJson(cert.data, [])), { code: cert.code, verifyUrl: verifyUrl(baseUrl, cert.code) });
    const filename = `${safeFilePart(cert.code)}-${Date.now()}.docx`;
    await fs.promises.writeFile(path.join(tpl.DIRS.generated, filename), out, { mode: 0o640 });
    return filename;
}

/** Fields as [{key,label,value}] for the given field list and values object. */
function buildData(fields, values) {
    return fields.map(f => ({ key: f.key, label: f.label, value: str(values[f.key]) }));
}

function derive(fields, data, explicit) {
    const val = (k) => (data.find(d => d.key === k) || {}).value || '';
    return {
        recipient: fields.some(f => f.key === 'name') ? val('name') : str(explicit.recipientName),
        reference: fields.some(f => f.key === 'ref') ? val('ref') : str(explicit.referenceNo)
    };
}

/**
 * Prepare (but do not save) a new certificate. Returns { draft, template }.
 * Throws CertificateError when invalid. `draft` is also used to re-fill the form.
 */
async function prepareIssue({ templateId, values = {}, code, recipientName, referenceNo, certificateType, showPdf = true, notes }) {
    let template = null;
    if (templateId !== undefined && templateId !== null && templateId !== '' && templateId !== 'none') {
        await ensureBuiltinTemplates();
        template = await CertificateTemplate.findByPk(templateId);
        if (!template) throw new CertificateError('The selected template does not exist.', 404);
    }
    const fields = template ? parseJson(template.fields, []) : [];
    const data = buildData(fields, values);
    const { recipient, reference } = derive(fields, data, { recipientName, referenceNo });
    const draft = {
        code: normalizeCode(code) || generateCode(),
        recipient_name: recipient,
        reference_no: reference || null,
        certificate_type: str(certificateType) || (template && template.certificate_type) || null,
        data: JSON.stringify(data),
        show_pdf: showPdf !== false,
        status: 'valid',
        notes: str(notes) || null
    };
    return { draft, template };
}

async function issueCertificate(opts) {
    const { draft, template } = await prepareIssue(opts);
    if (template && !template.is_active) throw new CertificateError('That template is inactive.');
    if (!draft.recipient_name) throw new CertificateError('Recipient name is required.');
    if (!CODE_PATTERN.test(draft.code)) throw new CertificateError('Verification code may only contain letters, digits and dashes (4–64 characters).');
    checkPdf(opts.pdf);
    if (await Certificate.findOne({ where: { code: draft.code } })) throw new CertificateError('That verification code is already in use.', 409);

    const cert = await Certificate.create({ ...draft, template_id: template ? template.id : null, issued_by_user: opts.issuedBy || null });
    try {
        const updates = {};
        if (template) updates.docx_filename = await generateDocx(cert, template, opts.baseUrl);
        if (opts.pdf && opts.pdf.buffer) updates.pdf_filename = await savePdf(cert, opts.pdf);
        if (Object.keys(updates).length) await cert.update(updates);
    } catch (err) {
        await cert.destroy(); // don't leave a half-issued certificate behind
        throw new CertificateError('Could not generate the certificate: ' + err.message, 500);
    }
    logger.info(`Certificate ${cert.code} issued by ${opts.issuedBy || 'unknown'}`);
    return cert;
}

async function findCertificate({ id, code }) {
    let cert = null;
    if (id !== undefined && id !== null && id !== '') cert = await Certificate.findByPk(id);
    else if (code) {
        const c = normalizeCode(code);
        if (CODE_PATTERN.test(c)) cert = await Certificate.findOne({ where: { code: c } });
    }
    if (!cert) throw new CertificateError('Certificate not found.', 404);
    return cert;
}

/**
 * Update a certificate. `values` is merged into the existing field values, so
 * callers may send only what changes. Unspecified options keep their value.
 */
async function updateCertificate(cert, { values, recipientName, referenceNo, certificateType, showPdf, status, revokedReason, notes, pdf, removePdf, actor, baseUrl }) {
    const template = cert.template_id ? await CertificateTemplate.findByPk(cert.template_id) : null;
    const oldData = parseJson(cert.data, []);
    // Keep the field list the certificate was issued with, so a later template change cannot drop data
    const fields = oldData.length ? oldData.map(d => ({ key: d.key, label: d.label })) : (template ? parseJson(template.fields, []) : []);
    const merged = { ...dataToValues(oldData), ...(values || {}) };
    const data = buildData(fields, merged);
    const derived = derive(fields, data, {
        recipientName: recipientName !== undefined ? recipientName : cert.recipient_name,
        referenceNo: referenceNo !== undefined ? referenceNo : cert.reference_no
    });
    if (!derived.recipient) throw new CertificateError('Recipient name is required.');
    if (status !== undefined && !['valid', 'revoked'].includes(status)) throw new CertificateError('Status must be "valid" or "revoked".');
    checkPdf(pdf);

    const newStatus = status !== undefined ? status : cert.status;
    const dataChanged = JSON.stringify(data) !== JSON.stringify(buildData(fields, dataToValues(oldData)));
    const updates = {
        recipient_name: derived.recipient,
        reference_no: derived.reference || null,
        data: JSON.stringify(data),
        status: newStatus,
        revoked_reason: newStatus === 'revoked' ? (revokedReason !== undefined ? (str(revokedReason) || null) : cert.revoked_reason) : null
    };
    if (certificateType !== undefined) updates.certificate_type = str(certificateType) || cert.certificate_type;
    if (showPdf !== undefined) updates.show_pdf = !!showPdf;
    if (notes !== undefined) updates.notes = str(notes) || null;
    if (newStatus !== cert.status) logger.info(`Certificate ${cert.code} set to ${newStatus} by ${actor || 'unknown'}`);
    await cert.update(updates);

    if (template && (dataChanged || !cert.docx_filename)) {
        const old = cert.docx_filename;
        await cert.update({ docx_filename: await generateDocx(cert, template, baseUrl) });
        removeFile(tpl.DIRS.generated, old);
    }
    if (pdf && pdf.buffer) {
        const old = cert.pdf_filename;
        await cert.update({ pdf_filename: await savePdf(cert, pdf) });
        removeFile(tpl.DIRS.pdfs, old);
    } else if (removePdf && cert.pdf_filename) {
        removeFile(tpl.DIRS.pdfs, cert.pdf_filename);
        await cert.update({ pdf_filename: null });
    }
    return cert;
}

async function deleteCertificate(cert, actor) {
    removeFile(tpl.DIRS.generated, cert.docx_filename);
    removeFile(tpl.DIRS.pdfs, cert.pdf_filename);
    await cert.destroy();
    logger.info(`Certificate ${cert.code} deleted by ${actor || 'unknown'}`);
    return true;
}

async function listCertificates({ search, status, templateId, limit = 50, offset = 0 } = {}) {
    const where = {};
    if (status) where.status = status;
    if (templateId) where.template_id = templateId;
    if (str(search)) {
        const q = `%${str(search)}%`;
        where[Op.or] = [{ recipient_name: { [Op.like]: q } }, { code: { [Op.like]: q } }, { reference_no: { [Op.like]: q } }, { certificate_type: { [Op.like]: q } }];
    }
    const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const off = Math.max(parseInt(offset, 10) || 0, 0);
    const { rows, count } = await Certificate.findAndCountAll({
        where, limit: lim, offset: off, order: [['createdAt', 'DESC']],
        include: [{ model: CertificateTemplate, as: 'template', attributes: ['id', 'name'] }]
    });
    return { total: count, limit: lim, offset: off, rows };
}

/** Find by reference number + recipient name (both compared loosely). */
async function lookupByReference(ref, name) {
    const candidates = await Certificate.findAll({ where: { reference_no: { [Op.ne]: null } } });
    return candidates.find(c => normalizeText(c.reference_no) === normalizeText(ref) && normalizeText(c.recipient_name) === normalizeText(name)) || null;
}

/** Full admin view of a certificate (for MCP / REST). */
function serializeCertificate(cert, baseUrl) {
    return {
        id: cert.id,
        code: cert.code,
        verify_url: verifyUrl(baseUrl, cert.code),
        status: cert.status,
        revoked_reason: cert.revoked_reason,
        recipient_name: cert.recipient_name,
        reference_no: cert.reference_no,
        certificate_type: cert.certificate_type,
        template: cert.template ? { id: cert.template.id, name: cert.template.name } : (cert.template_id ? { id: cert.template_id } : null),
        fields: parseJson(cert.data, []),
        has_docx: !!cert.docx_filename,
        has_pdf: !!cert.pdf_filename,
        show_pdf: !!cert.show_pdf,
        public_pdf_url: cert.pdf_filename && cert.show_pdf && cert.status === 'valid' ? `${verifyUrl(baseUrl, cert.code)}/certificate.pdf` : null,
        issued_by: cert.issued_by_user,
        notes: cert.notes,
        createdAt: cert.createdAt,
        updatedAt: cert.updatedAt
    };
}

/** What the public verification page reveals (no notes, no internal ids). */
function publicView(cert, baseUrl) {
    if (!cert) return { found: false };
    return {
        found: true,
        valid: cert.status === 'valid',
        status: cert.status,
        recipient_name: cert.recipient_name,
        certificate_type: cert.certificate_type,
        reference_no: cert.reference_no,
        details: parseJson(cert.data, []).filter(d => d.value && !['name', 'ref'].includes(d.key)).map(d => ({ label: d.label, value: d.value })),
        code: cert.code,
        verify_url: verifyUrl(baseUrl, cert.code),
        pdf_url: cert.status === 'valid' && cert.show_pdf && cert.pdf_filename ? `${verifyUrl(baseUrl, cert.code)}/certificate.pdf` : null
    };
}

const files = {
    docx: (cert) => cert.docx_filename ? path.join(tpl.DIRS.generated, path.basename(cert.docx_filename)) : null,
    pdf: (cert) => cert.pdf_filename ? path.join(tpl.DIRS.pdfs, path.basename(cert.pdf_filename)) : null,
    docxDownloadName: (cert) => `${safeFilePart(String(cert.recipient_name).replace(/\s+/g, '-'))}-${safeFilePart(cert.code)}.docx`
};

module.exports = {
    CertificateError,
    CODE_PATTERN,
    generateCode,
    normalizeCode,
    parseJson,
    safeFilePart,
    verifyUrl,
    ensureBuiltinTemplates,
    listTemplates,
    getTemplate,
    createTemplate,
    updateTemplate,
    deleteTemplate,
    templateFile,
    serializeTemplate,
    prepareIssue,
    issueCertificate,
    findCertificate,
    updateCertificate,
    deleteCertificate,
    listCertificates,
    lookupByReference,
    serializeCertificate,
    publicView,
    files
};
