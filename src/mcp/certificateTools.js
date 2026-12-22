/**
 * MCP tools for certificates and certificate templates.
 * Shares all rules with the admin panel through services/certificateService.
 */
const fs = require('fs');
const svc = require('../services/certificateService');

const ACTOR = 'AI connector';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const certRef = {
    id: { type: 'integer', description: 'Certificate ID' },
    code: { type: 'string', description: 'Verification code printed on the certificate, e.g. MORPH-AB3CD-EF4GH' }
};

const TOOLS = [
    {
        name: 'list_certificate_templates',
        description: 'List Word certificate templates with their placeholder fields. Use a template id with issue_certificate; pass the field keys in "fields".',
        inputSchema: {
            type: 'object',
            properties: { include_inactive: { type: 'boolean', description: 'Also list deactivated templates (default true)' } },
            additionalProperties: false
        }
    },
    {
        name: 'get_certificate_template',
        description: 'Get one certificate template and the fields it expects.',
        inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'Template ID' } }, required: ['id'] }
    },
    {
        name: 'download_certificate_template',
        description: 'Download a template\'s .docx file (base64), e.g. to edit the design and upload it again with update_certificate_template.',
        inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'Template ID' } }, required: ['id'] }
    },
    {
        name: 'upload_certificate_template',
        description: 'Upload a new Word (.docx) certificate template. Placeholders are written {{field_name}} (letters, digits, _). {{qr}}, {{code}} and {{verify_url}} are filled automatically; every other placeholder becomes a field.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Template name, e.g. "Workshop Participation"' },
                certificate_type: { type: 'string', description: 'e.g. "Certificate of Participation"' },
                description: { type: 'string' },
                file_base64: { type: 'string', description: 'The .docx file, base64-encoded (max 10 MB)' },
                file_name: { type: 'string', description: 'Original file name, must end in .docx' }
            },
            required: ['name', 'file_base64']
        }
    },
    {
        name: 'update_certificate_template',
        description: 'Rename, (de)activate or replace the .docx of a template. Certificates already issued keep their own Word file.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'integer', description: 'Template ID' },
                name: { type: 'string' },
                certificate_type: { type: 'string' },
                description: { type: 'string' },
                is_active: { type: 'boolean' },
                file_base64: { type: 'string', description: 'Replacement .docx, base64-encoded' },
                file_name: { type: 'string' }
            },
            required: ['id']
        }
    },
    {
        name: 'delete_certificate_template',
        description: 'Delete an unused, uploaded template. Templates already used for certificates (or built-in ones) can only be deactivated.',
        inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'Template ID' } }, required: ['id'] }
    },
    {
        name: 'issue_certificate',
        description: 'Issue a certificate. With template_id, a Word file is generated with the QR code inside (fetch it with download_certificate_docx). Without a template, recipient_name is required and the final PDF can be attached. Returns the verification code and link.',
        inputSchema: {
            type: 'object',
            properties: {
                template_id: { type: 'integer', description: 'Template to fill (see list_certificate_templates). Omit for a PDF-only certificate.' },
                fields: { type: 'object', additionalProperties: { type: 'string' }, description: 'Template field values by key, e.g. {"name": "...", "designation": "Research Fellow", "date": "22 December 2026"}' },
                recipient_name: { type: 'string', description: 'Needed only if the template has no {{name}} field' },
                reference_no: { type: 'string', description: 'Needed only if the template has no {{ref}} field. Any format.' },
                certificate_type: { type: 'string', description: 'Defaults to the template\'s type' },
                code: { type: 'string', description: 'Optional. Only to register a code already printed on a certificate; otherwise one is generated.' },
                show_pdf: { type: 'boolean', description: 'Offer the signed PDF on the public verify page (default true)' },
                notes: { type: 'string', description: 'Internal notes, never public' },
                pdf_base64: { type: 'string', description: 'Optional final signed PDF, base64-encoded (max 15 MB)' }
            }
        }
    },
    {
        name: 'list_certificates',
        description: 'List issued certificates, newest first. Filter by text (name, code, reference, type), status or template.',
        inputSchema: {
            type: 'object',
            properties: {
                search: { type: 'string' },
                status: { type: 'string', enum: ['valid', 'revoked'] },
                template_id: { type: 'integer' },
                limit: { type: 'integer', description: 'Default 50, max 200' },
                offset: { type: 'integer', description: 'Default 0' }
            }
        }
    },
    {
        name: 'get_certificate',
        description: 'Get one certificate (all fields, files, status, internal notes) by id or verification code.',
        inputSchema: { type: 'object', properties: certRef }
    },
    {
        name: 'update_certificate',
        description: 'Change a certificate. "fields" is merged: send only what changes. Changing fields regenerates the Word file (same QR code). Use status "valid" to reinstate a revoked certificate.',
        inputSchema: {
            type: 'object',
            properties: {
                ...certRef,
                fields: { type: 'object', additionalProperties: { type: 'string' } },
                recipient_name: { type: 'string' },
                reference_no: { type: 'string' },
                certificate_type: { type: 'string' },
                show_pdf: { type: 'boolean' },
                status: { type: 'string', enum: ['valid', 'revoked'] },
                revoked_reason: { type: 'string' },
                notes: { type: 'string' },
                remove_pdf: { type: 'boolean', description: 'Remove the attached signed PDF' }
            }
        }
    },
    {
        name: 'revoke_certificate',
        description: 'Revoke a certificate: the verify page will say it is no longer valid and its PDF is no longer served. The record is kept.',
        inputSchema: { type: 'object', properties: { ...certRef, reason: { type: 'string', description: 'Internal reason' } } }
    },
    {
        name: 'attach_certificate_pdf',
        description: 'Attach or replace the final signed PDF of a certificate (shown on the verify page if show_pdf is on).',
        inputSchema: {
            type: 'object',
            properties: { ...certRef, pdf_base64: { type: 'string', description: 'PDF, base64-encoded (max 15 MB)' } },
            required: ['pdf_base64']
        }
    },
    {
        name: 'download_certificate_docx',
        description: 'Download the generated Word (.docx) certificate, with the QR code inside, as a base64 file.',
        inputSchema: { type: 'object', properties: certRef }
    },
    {
        name: 'delete_certificate',
        description: 'Permanently delete a certificate and its files. Its QR code will then show "not found". Prefer revoke_certificate.',
        inputSchema: { type: 'object', properties: certRef }
    },
    {
        name: 'verify_certificate',
        description: 'Check a certificate exactly as the public /verify page does: by code, or by reference number + recipient name.',
        inputSchema: {
            type: 'object',
            properties: {
                code: { type: 'string' },
                reference_no: { type: 'string' },
                recipient_name: { type: 'string' }
            }
        }
    }
];

const NAMES = new Set(TOOLS.map(t => t.name));

function decodeBase64(b64, label) {
    const clean = String(b64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    if (!clean) throw new svc.CertificateError(`${label} is empty.`);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new svc.CertificateError(`${label} is not valid base64.`);
    return Buffer.from(clean, 'base64');
}

function fileContent(buffer, filename, mimeType, uri, summary) {
    return {
        __mcpContent: [
            { type: 'text', text: summary },
            { type: 'resource', resource: { uri, mimeType, blob: buffer.toString('base64') } }
        ],
        filename
    };
}

async function findCert(args) {
    if ((args.id === undefined || args.id === null) && !args.code) throw new svc.CertificateError('Give the certificate id or code.');
    return svc.findCertificate({ id: args.id, code: args.code });
}

async function execute(name, args = {}, context = {}) {
    const baseUrl = context.baseUrl || process.env.BASE_URL || '';
    switch (name) {
        case 'list_certificate_templates': {
            const list = await svc.listTemplates({ includeInactive: args.include_inactive !== false });
            return { templates: list.map(t => svc.serializeTemplate(t.model, t.issued)) };
        }
        case 'get_certificate_template':
            return svc.serializeTemplate(await svc.getTemplate(args.id));
        case 'download_certificate_template': {
            const t = await svc.getTemplate(args.id);
            const f = svc.templateFile(t);
            const buffer = await fs.promises.readFile(f.path);
            return fileContent(buffer, f.downloadName, DOCX_MIME, `morph://certificate-templates/${t.id}/${f.downloadName}`,
                `Template "${t.name}" (${f.downloadName}, ${buffer.length} bytes) attached as base64.`);
        }
        case 'upload_certificate_template': {
            const { template, warnings } = await svc.createTemplate({
                name: args.name, certificate_type: args.certificate_type, description: args.description,
                buffer: decodeBase64(args.file_base64, 'file_base64'), originalName: args.file_name || 'template.docx'
            });
            return { template: svc.serializeTemplate(template), warnings };
        }
        case 'update_certificate_template': {
            const { template, warnings } = await svc.updateTemplate(args.id, {
                name: args.name, certificate_type: args.certificate_type, description: args.description, is_active: args.is_active,
                buffer: args.file_base64 ? decodeBase64(args.file_base64, 'file_base64') : undefined,
                originalName: args.file_name || 'template.docx'
            });
            return { template: svc.serializeTemplate(template), warnings };
        }
        case 'delete_certificate_template':
            await svc.deleteTemplate(args.id);
            return { deleted: true, id: args.id };

        case 'issue_certificate': {
            const cert = await svc.issueCertificate({
                templateId: args.template_id,
                values: args.fields || {},
                code: args.code,
                recipientName: args.recipient_name,
                referenceNo: args.reference_no,
                certificateType: args.certificate_type,
                showPdf: args.show_pdf !== false,
                notes: args.notes,
                pdf: args.pdf_base64 ? { buffer: decodeBase64(args.pdf_base64, 'pdf_base64'), originalName: 'certificate.pdf' } : null,
                issuedBy: ACTOR,
                baseUrl
            });
            return {
                certificate: svc.serializeCertificate(cert, baseUrl),
                next_steps: cert.docx_filename
                    ? 'Call download_certificate_docx to get the Word file, check and sign it, then optionally attach_certificate_pdf.'
                    : 'Place the QR code for verify_url and the code on the certificate design, then attach_certificate_pdf.'
            };
        }
        case 'list_certificates': {
            const r = await svc.listCertificates({ search: args.search, status: args.status, templateId: args.template_id, limit: args.limit, offset: args.offset });
            return { total: r.total, limit: r.limit, offset: r.offset, certificates: r.rows.map(c => svc.serializeCertificate(c, baseUrl)) };
        }
        case 'get_certificate': {
            const cert = await findCert(args);
            await cert.reload({ include: [{ association: 'template', attributes: ['id', 'name'] }] });
            return svc.serializeCertificate(cert, baseUrl);
        }
        case 'update_certificate': {
            const cert = await findCert(args);
            await svc.updateCertificate(cert, {
                values: args.fields, recipientName: args.recipient_name, referenceNo: args.reference_no,
                certificateType: args.certificate_type, showPdf: args.show_pdf, status: args.status,
                revokedReason: args.revoked_reason, notes: args.notes, removePdf: !!args.remove_pdf,
                actor: ACTOR, baseUrl
            });
            return svc.serializeCertificate(cert, baseUrl);
        }
        case 'revoke_certificate': {
            const cert = await findCert(args);
            await svc.updateCertificate(cert, { status: 'revoked', revokedReason: args.reason || '', actor: ACTOR, baseUrl });
            return svc.serializeCertificate(cert, baseUrl);
        }
        case 'attach_certificate_pdf': {
            const cert = await findCert(args);
            await svc.updateCertificate(cert, { pdf: { buffer: decodeBase64(args.pdf_base64, 'pdf_base64'), originalName: 'certificate.pdf' }, actor: ACTOR, baseUrl });
            return svc.serializeCertificate(cert, baseUrl);
        }
        case 'download_certificate_docx': {
            const cert = await findCert(args);
            const p = svc.files.docx(cert);
            if (!p) throw new svc.CertificateError('This certificate has no Word file (it was issued without a template).', 404);
            const buffer = await fs.promises.readFile(p);
            const filename = svc.files.docxDownloadName(cert);
            return fileContent(buffer, filename, DOCX_MIME, `morph://certificates/${cert.code}/${filename}`,
                `Certificate for ${cert.recipient_name} (${filename}, ${buffer.length} bytes) attached as base64. Verify link: ${svc.verifyUrl(baseUrl, cert.code)}`);
        }
        case 'delete_certificate': {
            const cert = await findCert(args);
            await svc.deleteCertificate(cert, ACTOR);
            return { deleted: true, id: cert.id, code: cert.code };
        }
        case 'verify_certificate': {
            if (args.code) {
                const code = svc.normalizeCode(args.code);
                const cert = svc.CODE_PATTERN.test(code) ? await svc.findCertificate({ code }).catch(() => null) : null;
                return svc.publicView(cert, baseUrl);
            }
            if (args.reference_no && args.recipient_name) {
                return svc.publicView(await svc.lookupByReference(args.reference_no, args.recipient_name), baseUrl);
            }
            throw new svc.CertificateError('Give a code, or both reference_no and recipient_name.');
        }
        default:
            return undefined;
    }
}

module.exports = { TOOLS, NAMES, execute };
