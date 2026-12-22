const formsService = require('../services/formsConnectorService');
const certificateTools = require('./certificateTools');

const SERVER_INFO = {
    name: 'morph-forms-connector',
    version: '1.1.0'
};

const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';

const FIELD_SCHEMA = {
    type: 'object',
    properties: {
        label: { type: 'string', description: 'Display label shown to users' },
        name: { type: 'string', description: 'Optional machine field key (auto-generated if omitted)' },
        type: {
            type: 'string',
            enum: ['text', 'email', 'textarea', 'select', 'checkbox', 'number', 'pdf'],
            description: 'Field input type. Use "pdf" for sanitized PDF file upload.'
        },
        options: {
            type: 'string',
            description: 'Comma-separated options for "select", declaration text for "checkbox", or upload instructions for "pdf".'
        },
        required: { type: 'boolean', description: 'Whether the field is required' },
        order: { type: 'integer', description: 'Zero-based display order' }
    },
    required: ['label', 'type']
};

const FORM_TOOLS = [
    {
        name: 'list_forms',
        description: 'List all custom forms with their IDs, slugs, statuses, field counts, and response counts.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        }
    },
    {
        name: 'get_form',
        description: 'Get a single custom form and all of its fields by numeric id or URL slug.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'integer', description: 'Form ID' },
                slug: { type: 'string', description: 'Form URL slug' }
            }
        }
    },
    {
        name: 'create_form',
        description: 'Create a new custom form with fields (supports text, email, textarea, select, checkbox, number, pdf).',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Form title' },
                slug: { type: 'string', description: 'Optional URL slug (auto-generated from title if omitted)' },
                description: { type: 'string', description: 'Form description / circular text (supports line breaks)' },
                status: { type: 'string', enum: ['Active', 'Inactive'], default: 'Active' },
                fields: { type: 'array', items: FIELD_SCHEMA }
            },
            required: ['title']
        }
    },
    {
        name: 'update_form',
        description: 'Update an existing custom form metadata (title, slug, description, status) and/or replace its fields.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'integer', description: 'Form ID to update' },
                title: { type: 'string' },
                slug: { type: 'string' },
                description: { type: 'string' },
                status: { type: 'string', enum: ['Active', 'Inactive'] },
                fields: { type: 'array', items: FIELD_SCHEMA, description: 'If provided, replaces all fields on the form' }
            },
            required: ['id']
        }
    },
    {
        name: 'delete_form',
        description: 'Delete a custom form and all of its fields and responses by form ID.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'integer', description: 'Form ID to delete' }
            },
            required: ['id']
        }
    },
    {
        name: 'list_form_responses',
        description: 'List submitted responses for a custom form (by formId or slug), including labeled values and PDF attachment URLs.',
        inputSchema: {
            type: 'object',
            properties: {
                formId: { type: 'integer', description: 'Form ID' },
                slug: { type: 'string', description: 'Form slug' },
                limit: { type: 'integer', description: 'Max responses to return (default 50, max 200)' },
                offset: { type: 'integer', description: 'Pagination offset (default 0)' }
            }
        }
    },
    {
        name: 'get_form_response',
        description: 'Get a single form submission response by its responseId, with labeled values and PDF attachment URLs.',
        inputSchema: {
            type: 'object',
            properties: {
                responseId: { type: 'integer', description: 'Response ID' }
            },
            required: ['responseId']
        }
    },
    {
        name: 'delete_form_response',
        description: 'Delete a single form submission response by responseId.',
        inputSchema: {
            type: 'object',
            properties: {
                responseId: { type: 'integer', description: 'Response ID' }
            },
            required: ['responseId']
        }
    }
];

const TOOLS = [...FORM_TOOLS, ...certificateTools.TOOLS];

async function executeTool(name, args = {}, context = {}) {
    if (certificateTools.NAMES.has(name)) {
        return await certificateTools.execute(name, args, context);
    }

    const baseUrl = context.baseUrl || process.env.BASE_URL || '';

    switch (name) {
        case 'list_forms':
            return await formsService.listForms();
        case 'get_form': {
            const form = await formsService.getForm(args);
            if (!form) throw new Error('Form not found.');
            return form;
        }
        case 'create_form':
            return await formsService.createForm(args);
        case 'update_form': {
            const updated = await formsService.updateForm(args);
            if (!updated) throw new Error('Form not found.');
            return updated;
        }
        case 'delete_form': {
            const ok = await formsService.deleteForm(args);
            return { deleted: ok, id: args.id };
        }
        case 'list_form_responses': {
            const result = await formsService.listFormResponses({ ...args, baseUrl });
            if (!result) throw new Error('Form not found.');
            return result;
        }
        case 'get_form_response': {
            const resp = await formsService.getFormResponse({ ...args, baseUrl });
            if (!resp) throw new Error('Response not found.');
            return resp;
        }
        case 'delete_form_response': {
            const ok = await formsService.deleteFormResponse(args);
            return { deleted: ok, responseId: args.responseId };
        }
        default:
            throw new Error(`Unknown tool: ${name}`);
    }
}

/**
 * Handle a single JSON-RPC 2.0 MCP message. Returns null for notifications (no id).
 */
async function handleMcpMessage(msg, context = {}) {
    if (!msg || msg.jsonrpc !== '2.0' || !msg.method) {
        return {
            jsonrpc: '2.0',
            id: msg && msg.id !== undefined ? msg.id : null,
            error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
        };
    }

    const { id, method, params = {} } = msg;

    // Notifications do not expect a response
    if (id === undefined || id === null) {
        return null;
    }

    try {
        if (method === 'initialize') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: params.protocolVersion || SUPPORTED_PROTOCOL_VERSION,
                    capabilities: {
                        tools: { listChanged: false }
                    },
                    serverInfo: SERVER_INFO
                }
            };
        }

        if (method === 'ping') {
            return { jsonrpc: '2.0', id, result: {} };
        }

        if (method === 'tools/list') {
            return {
                jsonrpc: '2.0',
                id,
                result: { tools: TOOLS }
            };
        }

        if (method === 'tools/call') {
            const toolName = params.name;
            const toolArgs = params.arguments || {};
            try {
                const data = await executeTool(toolName, toolArgs, context);
                // Tools that return files hand over ready-made MCP content (text + embedded resource)
                const content = data && Array.isArray(data.__mcpContent)
                    ? data.__mcpContent
                    : [{ type: 'text', text: JSON.stringify(data, null, 2) }];
                return {
                    jsonrpc: '2.0',
                    id,
                    result: { content, isError: false }
                };
            } catch (toolErr) {
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [
                            {
                                type: 'text',
                                text: `Error: ${toolErr.message}`
                            }
                        ],
                        isError: true
                    }
                };
            }
        }

        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
        };
    } catch (err) {
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: err.message || 'Internal error' }
        };
    }
}

module.exports = {
    SERVER_INFO,
    TOOLS,
    handleMcpMessage
};
