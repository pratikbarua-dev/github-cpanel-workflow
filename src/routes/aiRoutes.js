const express = require('express');
const router = express.Router();
const { requireAiConnectorAuth } = require('../middleware/aiAuth');
const { handleMcpMessage, SERVER_INFO } = require('../mcp/mcpDispatcher');
const formsService = require('../services/formsConnectorService');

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

module.exports = router;
