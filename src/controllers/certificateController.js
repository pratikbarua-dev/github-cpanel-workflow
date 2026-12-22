const multer = require('multer');
const { Certificate, CertificateTemplate } = require('../models');
const logger = require('../config/logger');
const svc = require('../services/certificateService');

// qrcode is loaded lazily so a server where `npm install` has not been re-run
// still boots; only QR images are unavailable until it is.
let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) {
    logger.warn('qrcode package not installed: certificate QR images are disabled until `npm install` is run');
}

const baseUrl = (req) => (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
const actor = (req) => req.user && req.user.email;

// Multipart parsers (memory; files are validated by the service before anything is written)
function multipart(field, maxMb) {
    const mw = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMb * 1024 * 1024, files: 1 } }).single(field);
    return (req, res, next) => mw(req, res, (err) => {
        if (err) req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? `File is larger than ${maxMb} MB.` : err.message;
        next();
    });
}
exports.pdfUpload = multipart('pdf', 15);
exports.templateUpload = multipart('template', 10);

const pdfFromReq = (req) => req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null;

// Field values from the admin form (inputs are named f_<placeholder>)
function formValues(body) {
    const values = {};
    for (const [k, v] of Object.entries(body)) if (k.startsWith('f_')) values[k.slice(2)] = v;
    return values;
}

function userMessage(err, fallback) {
    if (err instanceof svc.CertificateError) return err.message;
    logger.error(`${fallback}: ${err.message}`);
    return `${fallback}: ${err.message}`;
}

// ---------- Public ----------

function renderVerify(res, status, locals) {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.status(status).render('verify', {
        title: 'Verify a Certificate', code: '', certificate: null, details: [], searched: false,
        lookup: { ref: '', name: '' }, error: null, pdfAvailable: false, ...locals
    });
}

exports.getVerify = async (req, res) => {
    if (req.query.code) return res.redirect(`/verify/${encodeURIComponent(svc.normalizeCode(req.query.code))}`);

    const ref = String(req.query.ref || '').trim();
    const name = String(req.query.name || '').trim();
    if (!ref && !name) return renderVerify(res, 200, {});
    if (!ref || !name) return renderVerify(res, 400, { lookup: { ref, name }, searched: true, error: 'Enter both the reference number and the recipient name.' });
    try {
        const match = await svc.lookupByReference(ref, name);
        if (match) return res.redirect(`/verify/${encodeURIComponent(match.code)}`);
        renderVerify(res, 404, { lookup: { ref, name }, searched: true });
    } catch (err) {
        logger.error(`Certificate lookup failed: ${err.message}`);
        renderVerify(res, 500, { lookup: { ref, name }, searched: true, error: 'Verification is temporarily unavailable. Please try again later.' });
    }
};

exports.getVerifyResult = async (req, res) => {
    const code = svc.normalizeCode(req.params.code);
    try {
        const certificate = svc.CODE_PATTERN.test(code) ? await Certificate.findOne({ where: { code } }) : null;
        const view = svc.publicView(certificate, baseUrl(req));
        renderVerify(res, certificate ? 200 : 404, {
            code, certificate, searched: true,
            details: view.found ? view.details : [],
            pdfAvailable: !!view.pdf_url
        });
    } catch (err) {
        logger.error(`Certificate lookup failed: ${err.message}`);
        renderVerify(res, 500, { code, searched: true, error: 'Verification is temporarily unavailable. Please try again later.' });
    }
};

exports.getVerifyPdf = async (req, res) => {
    const code = svc.normalizeCode(req.params.code);
    const cert = svc.CODE_PATTERN.test(code) ? await Certificate.findOne({ where: { code } }) : null;
    if (!cert || cert.status !== 'valid' || !cert.show_pdf || !cert.pdf_filename) return res.status(404).send('Not found');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('Content-Security-Policy', "default-src 'none'; script-src 'none'; object-src 'self'");
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('application/pdf');
    res.set('Content-Disposition', `inline; filename="certificate-${svc.safeFilePart(cert.code)}.pdf"`);
    res.sendFile(svc.files.pdf(cert));
};

// ---------- Admin: certificates ----------

exports.adminList = async (req, res) => {
    try {
        const certificates = await Certificate.findAll({
            include: [{ model: CertificateTemplate, as: 'template', attributes: ['name'] }],
            order: [['createdAt', 'DESC']]
        });
        res.render('admin/certificates/index', { certificates, path: '/certificates' });
    } catch (err) {
        logger.error(`Certificates list failed: ${err.message}`);
        res.status(500).send('Server Error');
    }
};

function formLocals(req, { certificate, template, isNew, error = null, saved = false }) {
    const fields = template ? svc.parseJson(template.fields, []) : [];
    const values = {};
    for (const d of svc.parseJson(certificate.data, [])) values[d.key] = d.value;
    return {
        certificate, template, fields, values, isNew, error, saved,
        verifyLink: isNew ? null : svc.verifyUrl(baseUrl(req), certificate.code),
        qrAvailable: !!QRCode,
        path: '/certificates'
    };
}

// Step 1: choose a template (or none). Step 2: the form.
exports.adminNew = async (req, res) => {
    await svc.ensureBuiltinTemplates();
    const choice = req.query.template;
    if (!choice) {
        const templates = await CertificateTemplate.findAll({ where: { is_active: true }, order: [['name', 'ASC']] });
        return res.render('admin/certificates/choose', { templates, path: '/certificates' });
    }
    let template = null;
    if (choice !== 'none') {
        template = await CertificateTemplate.findByPk(choice);
        if (!template || !template.is_active) return res.redirect('/admin/certificates/new');
    }
    res.render('admin/certificates/form', formLocals(req, {
        certificate: { code: svc.generateCode(), certificate_type: template ? template.certificate_type : '', status: 'valid', show_pdf: true },
        template, isNew: true
    }));
};

exports.adminCreate = async (req, res) => {
    const opts = {
        templateId: req.body.template_id,
        values: formValues(req.body),
        code: req.body.code,
        recipientName: req.body.recipient_name,
        referenceNo: req.body.reference_no,
        certificateType: req.body.certificate_type,
        showPdf: req.body.show_pdf === 'on',
        notes: req.body.notes,
        pdf: pdfFromReq(req),
        issuedBy: actor(req),
        baseUrl: baseUrl(req)
    };
    const fail = async (error) => {
        let draft = {}, template = null;
        try { ({ draft, template } = await svc.prepareIssue(opts)); } catch (e) { /* template gone */ }
        res.status(400).render('admin/certificates/form', formLocals(req, { certificate: draft, template, isNew: true, error }));
    };
    if (req.uploadError) return fail(req.uploadError);
    try {
        const cert = await svc.issueCertificate(opts);
        res.redirect(`/admin/certificates/${cert.id}/edit?saved=1`);
    } catch (err) {
        fail(userMessage(err, 'Could not issue the certificate'));
    }
};

exports.adminEdit = async (req, res) => {
    const certificate = await Certificate.findByPk(req.params.id);
    if (!certificate) return res.status(404).send('Certificate not found');
    const template = certificate.template_id ? await CertificateTemplate.findByPk(certificate.template_id) : null;
    res.render('admin/certificates/form', formLocals(req, { certificate, template, isNew: false, saved: req.query.saved === '1' }));
};

exports.adminUpdate = async (req, res) => {
    const certificate = await Certificate.findByPk(req.params.id);
    if (!certificate) return res.status(404).send('Certificate not found');
    const template = certificate.template_id ? await CertificateTemplate.findByPk(certificate.template_id) : null;
    const fail = (error) => res.status(400).render('admin/certificates/form', formLocals(req, { certificate, template, isNew: false, error }));
    if (req.uploadError) return fail(req.uploadError);
    try {
        await svc.updateCertificate(certificate, {
            values: formValues(req.body),
            recipientName: req.body.recipient_name,
            referenceNo: req.body.reference_no,
            certificateType: req.body.certificate_type,
            showPdf: req.body.show_pdf === 'on',
            status: req.body.status === 'revoked' ? 'revoked' : 'valid',
            revokedReason: req.body.revoked_reason || '',
            notes: req.body.notes || '',
            pdf: pdfFromReq(req),
            removePdf: req.body.remove_pdf === 'on',
            actor: actor(req),
            baseUrl: baseUrl(req)
        });
        res.redirect(`/admin/certificates/${certificate.id}/edit?saved=1`);
    } catch (err) {
        fail(userMessage(err, 'Could not save'));
    }
};

exports.adminDelete = async (req, res) => {
    const cert = await Certificate.findByPk(req.params.id);
    if (cert) await svc.deleteCertificate(cert, actor(req));
    res.redirect('/admin/certificates');
};

exports.adminDownloadDocx = async (req, res) => {
    const cert = await Certificate.findByPk(req.params.id);
    if (!cert || !cert.docx_filename) return res.status(404).send('No Word file for this certificate');
    res.download(svc.files.docx(cert), svc.files.docxDownloadName(cert));
};

exports.adminViewPdf = async (req, res) => {
    const cert = await Certificate.findByPk(req.params.id);
    if (!cert || !cert.pdf_filename) return res.status(404).send('No PDF for this certificate');
    res.set('Content-Security-Policy', "default-src 'none'; script-src 'none'; object-src 'self'");
    res.type('application/pdf');
    res.sendFile(svc.files.pdf(cert));
};

exports.adminQrPng = async (req, res) => {
    if (!QRCode) return res.status(503).send('QR generation unavailable: run npm install on the server.');
    const certificate = await Certificate.findByPk(req.params.id);
    if (!certificate) return res.status(404).send('Certificate not found');
    try {
        const png = await QRCode.toBuffer(svc.verifyUrl(baseUrl(req), certificate.code), { errorCorrectionLevel: 'M', margin: 2, width: 600 });
        res.set('Content-Type', 'image/png');
        if (req.query.download) res.set('Content-Disposition', `attachment; filename="qr-${svc.safeFilePart(certificate.code)}.png"`);
        res.send(png);
    } catch (err) {
        logger.error(`QR generation failed: ${err.message}`);
        res.status(500).send('QR generation failed');
    }
};

// ---------- Admin: templates ----------

exports.templatesList = async (req, res) => {
    const list = await svc.listTemplates();
    const counts = {};
    for (const t of list) counts[t.model.id] = t.issued;
    res.render('admin/certificates/templates', {
        templates: list.map(t => t.model), counts,
        error: req.query.error || null, saved: req.query.saved === '1', path: '/certificates'
    });
};

exports.templateNew = (req, res) => {
    res.render('admin/certificates/template-form', { template: {}, isNew: true, error: null, warnings: [], path: '/certificates' });
};

exports.templateEdit = async (req, res) => {
    const template = await CertificateTemplate.findByPk(req.params.id);
    if (!template) return res.status(404).send('Template not found');
    res.render('admin/certificates/template-form', { template, isNew: false, error: null, warnings: [], path: '/certificates' });
};

exports.templateCreate = async (req, res) => {
    const input = { name: req.body.name, certificate_type: req.body.certificate_type, description: req.body.description };
    const fail = (error) => res.status(400).render('admin/certificates/template-form', { template: input, isNew: true, error, warnings: [], path: '/certificates' });
    if (req.uploadError) return fail(req.uploadError);
    try {
        const { template, warnings } = await svc.createTemplate({ ...input, buffer: req.file && req.file.buffer, originalName: req.file && req.file.originalname });
        res.render('admin/certificates/template-form', { template, isNew: false, error: null, warnings, saved: true, path: '/certificates' });
    } catch (err) {
        fail(userMessage(err, 'Could not save the template'));
    }
};

exports.templateUpdate = async (req, res) => {
    const existing = await CertificateTemplate.findByPk(req.params.id);
    if (!existing) return res.status(404).send('Template not found');
    const fail = (error) => res.status(400).render('admin/certificates/template-form', { template: existing, isNew: false, error, warnings: [], path: '/certificates' });
    if (req.uploadError) return fail(req.uploadError);
    try {
        const { template, warnings } = await svc.updateTemplate(existing.id, {
            name: req.body.name || '',
            certificate_type: req.body.certificate_type || '',
            description: req.body.description || '',
            is_active: req.body.is_active === 'on',
            buffer: req.file && req.file.buffer,
            originalName: req.file && req.file.originalname
        });
        res.render('admin/certificates/template-form', { template, isNew: false, error: null, warnings, saved: true, path: '/certificates' });
    } catch (err) {
        fail(userMessage(err, 'Could not save the template'));
    }
};

exports.templateDownload = async (req, res) => {
    const template = await CertificateTemplate.findByPk(req.params.id);
    if (!template) return res.status(404).send('Template not found');
    const f = svc.templateFile(template);
    res.download(f.path, f.downloadName);
};

exports.templateDelete = async (req, res) => {
    try {
        await svc.deleteTemplate(req.params.id);
        res.redirect('/admin/certificates/templates?saved=1');
    } catch (err) {
        res.redirect('/admin/certificates/templates?error=' + encodeURIComponent(userMessage(err, 'Could not delete')));
    }
};
