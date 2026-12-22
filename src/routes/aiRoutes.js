const express = require('express');
const router = express.Router();
const { requireAiConnectorAuth } = require('../middleware/aiAuth');
const { handleMcpMessage, SERVER_INFO } = require('../mcp/mcpDispatcher');
const formsService = require('../services/formsConnectorService');
const certificateTools = require('../mcp/certificateTools');

function getRequestBaseUrl(req) {
    if (process.env.BASE_URL) return process.env.BASE_URL;
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.get('host');
    return host ? `${proto}://${host}` : '';
}

// =========================================================
// 1. Remote MCP Endpoint (for Claude Custom Connectors)
// =========================================================
router.get('/mcp', requireAiConnectorAuth, (req, res) => {
    res.json({
        ok: true,
        server: SERVER_INFO,
        transport: 'streamable-http',
        message: 'POST JSON-RPC 2.0 MCP requests to this endpoint.'
    });
});

router.post('/mcp', requireAiConnectorAuth, express.json(), async (req, res) => {
    const baseUrl = getRequestBaseUrl(req);
    const body = req.body;

    if (Array.isArray(body)) {
        const responses = [];
        for (const item of body) {
            const reply = await handleMcpMessage(item, { baseUrl });
            if (reply !== null) responses.push(reply);
        }
        if (responses.length === 0) return res.status(202).end();
        return res.json(responses);
    }

    const reply = await handleMcpMessage(body, { baseUrl });
    if (reply === null) {
        return res.status(202).end();
    }
    res.json(reply);
});

// =========================================================
// 2. REST API Endpoints (for GPT Actions / Scripts / Agents)
// =========================================================
router.use('/ai', requireAiConnectorAuth);

router.get('/ai/forms', async (req, res) => {
    try {
        const forms = await formsService.listForms();
        res.json({ success: true, forms });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/ai/forms/:id', async (req, res) => {
    try {
        const param = req.params.id;
        const form = /^\d+$/.test(param)
            ? await formsService.getForm({ id: Number(param) })
            : await formsService.getForm({ slug: param });
        if (!form) return res.status(404).json({ success: false, error: 'Form not found' });
        res.json({ success: true, form });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/ai/forms', express.json(), async (req, res) => {
    try {
        const form = await formsService.createForm(req.body);
        res.status(201).json({ success: true, form });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

router.put('/ai/forms/:id', express.json(), async (req, res) => {
    try {
        const form = await formsService.updateForm({ ...req.body, id: Number(req.params.id) });
        if (!form) return res.status(404).json({ success: false, error: 'Form not found' });
        res.json({ success: true, form });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

router.delete('/ai/forms/:id', async (req, res) => {
    try {
        const deleted = await formsService.deleteForm({ id: Number(req.params.id) });
        if (!deleted) return res.status(404).json({ success: false, error: 'Form not found' });
        res.json({ success: true, deleted: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/ai/forms/:id/responses', async (req, res) => {
    try {
        const param = req.params.id;
        const baseUrl = getRequestBaseUrl(req);
        const query = {
            limit: req.query.limit,
            offset: req.query.offset,
            baseUrl
        };
        const result = /^\d+$/.test(param)
            ? await formsService.listFormResponses({ ...query, formId: Number(param) })
            : await formsService.listFormResponses({ ...query, slug: param });

        if (!result) return res.status(404).json({ success: false, error: 'Form not found' });
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/ai/responses/:responseId', async (req, res) => {
    try {
        const resp = await formsService.getFormResponse({
            responseId: Number(req.params.responseId),
            baseUrl: getRequestBaseUrl(req)
        });
        if (!resp) return res.status(404).json({ success: false, error: 'Response not found' });
        res.json({ success: true, response: resp });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.delete('/ai/responses/:responseId', async (req, res) => {
    try {
        const deleted = await formsService.deleteFormResponse({ responseId: Number(req.params.responseId) });
        if (!deleted) return res.status(404).json({ success: false, error: 'Response not found' });
        res.json({ success: true, deleted: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ---------- Certificates (same rules as the MCP tools and the admin panel) ----------

// :ref is a numeric id or a verification code
const refArgs = (ref) => (/^\d+$/.test(ref) ? { id: Number(ref) } : { code: ref });

function certRoute(toolName, buildArgs, successStatus = 200) {
    return async (req, res) => {
        try {
            const data = await certificateTools.execute(toolName, buildArgs(req), { baseUrl: getRequestBaseUrl(req) });
            res.status(successStatus).json({ success: true, ...data });
        } catch (err) {
            res.status(err.status || 500).json({ success: false, error: err.message });
        }
    };
}

router.get('/ai/certificate-templates', certRoute('list_certificate_templates', (req) => ({ include_inactive: req.query.include_inactive !== 'false' })));
router.get('/ai/certificate-templates/:id', certRoute('get_certificate_template', (req) => ({ id: Number(req.params.id) })));
router.get('/ai/certificates', certRoute('list_certificates', (req) => ({
    search: req.query.search, status: req.query.status,
    template_id: req.query.template_id ? Number(req.query.template_id) : undefined,
    limit: req.query.limit, offset: req.query.offset
})));
router.post('/ai/certificates', express.json(), certRoute('issue_certificate', (req) => req.body || {}, 201));
router.get('/ai/certificates/:ref', certRoute('get_certificate', (req) => refArgs(req.params.ref)));
router.patch('/ai/certificates/:ref', express.json(), certRoute('update_certificate', (req) => ({ ...(req.body || {}), ...refArgs(req.params.ref) })));
router.post('/ai/certificates/:ref/revoke', express.json(), certRoute('revoke_certificate', (req) => ({ ...refArgs(req.params.ref), reason: (req.body || {}).reason })));
router.post('/ai/certificates/:ref/pdf', express.json(), certRoute('attach_certificate_pdf', (req) => ({ ...refArgs(req.params.ref), pdf_base64: (req.body || {}).pdf_base64 })));
router.delete('/ai/certificates/:ref', certRoute('delete_certificate', (req) => refArgs(req.params.ref)));
router.get('/ai/verify/:code', certRoute('verify_certificate', (req) => ({ code: req.params.code })));

// Binary download of the generated Word file
router.get('/ai/certificates/:ref/docx', async (req, res) => {
    try {
        const data = await certificateTools.execute('download_certificate_docx', refArgs(req.params.ref), { baseUrl: getRequestBaseUrl(req) });
        const blob = data.__mcpContent.find(c => c.type === 'resource').resource.blob;
        res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.set('Content-Disposition', `attachment; filename="${data.filename}"`);
        res.send(Buffer.from(blob, 'base64'));
    } catch (err) {
        res.status(err.status || 500).json({ success: false, error: err.message });
    }
});

module.exports = router;
