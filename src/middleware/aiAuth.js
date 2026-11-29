const crypto = require('crypto');

function sha256(value) {
    return crypto.createHash('sha256').update(String(value)).digest();
}

/**
 * Bearer / API-key authentication middleware for AI connectors (MCP & REST).
 * Requires AI_CONNECTOR_API_KEY to be set in environment variables.
 */
function requireAiConnectorAuth(req, res, next) {
    const configuredKey = process.env.AI_CONNECTOR_API_KEY;
    if (!configuredKey || configuredKey.trim().length < 16) {
        return res.status(503).json({
            error: 'AI connector is not configured. Set AI_CONNECTOR_API_KEY (min 16 chars) in .env.'
        });
    }

    const authHeader = req.headers.authorization || '';
    let token = '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
        token = authHeader.slice(7).trim();
    } else if (req.headers['x-api-key']) {
        token = String(req.headers['x-api-key']).trim();
    }

    if (!token) {
        return res.status(401).json({ error: 'Missing Authorization: Bearer <token> header.' });
    }

    const expectedHash = sha256(configuredKey.trim());
    const providedHash = sha256(token);
    if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
        return res.status(403).json({ error: 'Invalid AI connector API key.' });
    }

    next();
}

module.exports = { requireAiConnectorAuth };
