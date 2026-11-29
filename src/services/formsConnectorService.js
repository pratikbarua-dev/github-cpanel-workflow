const sequelize = require('../config/database');
const { CustomForm, FormField, FormResponse } = require('../models');

const VALID_FIELD_TYPES = new Set(['text', 'email', 'textarea', 'select', 'checkbox', 'number', 'pdf']);
const VALID_STATUSES = new Set(['Active', 'Inactive']);

function slugify(text) {
    return String(text || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || `form-${Date.now()}`;
}

function normalizeFields(fields) {
    if (!Array.isArray(fields)) {
        throw new Error('fields must be an array.');
    }
    return fields.map((f, idx) => {
        const type = String(f.type || 'text').toLowerCase();
        if (!VALID_FIELD_TYPES.has(type)) {
            throw new Error(`Invalid field type "${f.type}". Allowed: ${Array.from(VALID_FIELD_TYPES).join(', ')}`);
        }
        const label = String(f.label || '').trim();
        if (!label) {
            throw new Error(`Field at index ${idx} is missing a label.`);
        }
        const rawName = String(f.name || '').trim();
        const name = rawName
            ? rawName.replace(/[^a-zA-Z0-9_]/g, '_')
            : `field_${slugify(label).replace(/-/g, '_')}_${idx}`;

        let options = '';
        if (Array.isArray(f.options)) {
            options = f.options.join(', ');
        } else if (f.options !== undefined && f.options !== null) {
            options = String(f.options);
        }

        return {
            label,
            name,
            type,
            options,
            required: Boolean(f.required),
            order: typeof f.order === 'number' ? f.order : idx
        };
    });
}

async function listForms() {
    const forms = await CustomForm.findAll({
        include: [{ model: FormField }, { model: FormResponse, attributes: ['id'] }],
        order: [['createdAt', 'DESC']]
    });

    return forms.map(f => ({
        id: f.id,
        title: f.title,
        slug: f.slug,
        description: f.description,
        status: f.status,
        fieldCount: f.form_fields ? f.form_fields.length : 0,
        responseCount: f.form_responses ? f.form_responses.length : 0,
        publicPath: `/forms/${f.slug}`,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt
    }));
}

async function getForm({ id, slug }) {
    const where = id ? { id: Number(id) } : (slug ? { slug: String(slug) } : null);
    if (!where) throw new Error('Provide either id or slug.');

    const form = await CustomForm.findOne({
        where,
        include: [{ model: FormField }, { model: FormResponse, attributes: ['id'] }]
    });
    if (!form) return null;

    const fields = (form.form_fields || []).slice().sort((a, b) => a.order - b.order);
    return {
        id: form.id,
        title: form.title,
        slug: form.slug,
        description: form.description,
        status: form.status,
        publicPath: `/forms/${form.slug}`,
        responseCount: form.form_responses ? form.form_responses.length : 0,
        fields: fields.map(fld => ({
            id: fld.id,
            name: fld.name,
            label: fld.label,
            type: fld.type,
            options: fld.options,
            required: fld.required,
            order: fld.order
        })),
        createdAt: form.createdAt,
        updatedAt: form.updatedAt
    };
}

async function createForm({ title, slug, description = '', status = 'Active', fields = [] }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new Error('title is required.');
    const cleanStatus = VALID_STATUSES.has(status) ? status : 'Active';
    const cleanSlug = slugify(slug || cleanTitle);
    const normalizedFields = normalizeFields(fields);

    const createdId = await sequelize.transaction(async (t) => {
        const form = await CustomForm.create({
            title: cleanTitle,
            slug: cleanSlug,
            description: String(description || ''),
            status: cleanStatus
        }, { transaction: t });

        if (normalizedFields.length > 0) {
            await FormField.bulkCreate(
                normalizedFields.map(f => ({ ...f, customFormId: form.id })),
                { transaction: t }
            );
        }
        return form.id;
    });

    return getForm({ id: createdId });
}

async function updateForm({ id, title, slug, description, status, fields }) {
    const form = await CustomForm.findByPk(Number(id));
    if (!form) return null;

    const updates = {};
    if (title !== undefined) {
        const cleanTitle = String(title).trim();
        if (!cleanTitle) throw new Error('title cannot be empty.');
        updates.title = cleanTitle;
    }
    if (slug !== undefined) {
        updates.slug = slugify(slug);
    }
    if (description !== undefined) {
        updates.description = String(description);
    }
    if (status !== undefined) {
        if (!VALID_STATUSES.has(status)) {
            throw new Error('status must be Active or Inactive.');
        }
        updates.status = status;
    }

    const normalizedFields = fields !== undefined ? normalizeFields(fields) : null;

    await sequelize.transaction(async (t) => {
        if (Object.keys(updates).length > 0) {
            await form.update(updates, { transaction: t });
        }
        if (normalizedFields !== null) {
            await FormField.destroy({ where: { customFormId: form.id }, transaction: t });
            if (normalizedFields.length > 0) {
                await FormField.bulkCreate(
                    normalizedFields.map(f => ({ ...f, customFormId: form.id })),
                    { transaction: t }
                );
            }
        }
    });

    return getForm({ id: form.id });
}

async function deleteForm({ id }) {
    const deleted = await CustomForm.destroy({ where: { id: Number(id) } });
    return deleted > 0;
}

function formatResponseRecord(response, fields, baseUrl) {
    let raw = {};
    try {
        raw = JSON.parse(response.data || '{}');
    } catch {
        raw = {};
    }

    const fieldByName = new Map();
    for (const f of fields) {
        fieldByName.set(f.name, f);
    }

    const entries = {};
    const attachments = [];

    for (const [key, val] of Object.entries(raw)) {
        const field = fieldByName.get(key);
        const label = field ? field.label : key;
        let formattedVal = val;

        if (typeof val === 'string' && val.startsWith('/uploads/') && val.toLowerCase().endsWith('.pdf')) {
            const fullUrl = baseUrl ? `${baseUrl.replace(/\/$/, '')}${val}` : val;
            formattedVal = fullUrl;
            attachments.push({ field: label, name: key, path: val, url: fullUrl });
        }

        entries[label] = formattedVal;
    }

    return {
        id: response.id,
        customFormId: response.customFormId,
        submittedAt: response.createdAt,
        ipAddress: response.ip_address,
        values: entries,
        rawValues: raw,
        attachments
    };
}

async function listFormResponses({ formId, slug, limit = 50, offset = 0, baseUrl = '' }) {
    const where = formId ? { id: Number(formId) } : (slug ? { slug: String(slug) } : null);
    if (!where) throw new Error('Provide either formId or slug.');

    const form = await CustomForm.findOne({
        where,
        include: [{ model: FormField }]
    });
    if (!form) return null;

    const fields = (form.form_fields || []).slice().sort((a, b) => a.order - b.order);
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const { count, rows } = await FormResponse.findAndCountAll({
        where: { customFormId: form.id },
        order: [['createdAt', 'DESC']],
        limit: safeLimit,
        offset: safeOffset
    });

    return {
        form: { id: form.id, title: form.title, slug: form.slug },
        total: count,
        limit: safeLimit,
        offset: safeOffset,
        responses: rows.map(r => formatResponseRecord(r, fields, baseUrl))
    };
}

async function getFormResponse({ responseId, baseUrl = '' }) {
    const response = await FormResponse.findByPk(Number(responseId), {
        include: [{ model: CustomForm, include: [{ model: FormField }] }]
    });
    if (!response) return null;

    const fields = response.custom_form && response.custom_form.form_fields
        ? response.custom_form.form_fields.slice().sort((a, b) => a.order - b.order)
        : [];

    return {
        form: response.custom_form
            ? { id: response.custom_form.id, title: response.custom_form.title, slug: response.custom_form.slug }
            : null,
        ...formatResponseRecord(response, fields, baseUrl)
    };
}

async function deleteFormResponse({ responseId }) {
    const deleted = await FormResponse.destroy({ where: { id: Number(responseId) } });
    return deleted > 0;
}

module.exports = {
    listForms,
    getForm,
    createForm,
    updateForm,
    deleteForm,
    listFormResponses,
    getFormResponse,
    deleteFormResponse
};
