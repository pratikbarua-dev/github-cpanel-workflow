#!/usr/bin/env node
/**
 * Stdio MCP Server for MoRPH Forms & Responses.
 *
 * Modes:
 *  1) Remote proxy mode (recommended for managing production from Claude Desktop):
 *     Set MORPH_MCP_URL=https://morphbangladesh.org/api/mcp and AI_CONNECTOR_API_KEY=<key>
 *  2) Local DB mode:
 *     Omit MORPH_MCP_URL (uses .env / DB_DIALECT directly).
 */

const readline = require('readline');
const path = require('path');

// Load .env from repo root if present (quiet keeps stdout clean for JSON-RPC)
require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

// Keep stdout clean for JSON-RPC 2.0 frames; route logs to stderr
const originalLog = console.log;
console.log = (...args) => console.error(...args);

const remoteUrl = process.env.MORPH_MCP_URL;
const apiKey = process.env.AI_CONNECTOR_API_KEY;

let localDispatcher = null;
function getLocalDispatcher() {
    if (!localDispatcher) {
        localDispatcher = require('./mcpDispatcher');
    }
    return localDispatcher;
}

async function forwardRemote(msg) {
    if (!apiKey) {
        return {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            error: { code: -32000, message: 'AI_CONNECTOR_API_KEY is required when MORPH_MCP_URL is set.' }
        };
    }

    const res = await fetch(remoteUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(msg)
    });

    if (res.status === 202) {
        return null;
    }

    const text = await res.text();
    if (!res.ok) {
        return {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            error: { code: -32000, message: `Remote MCP HTTP ${res.status}: ${text}` }
        };
    }

    return JSON.parse(text);
}

const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
});

rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
        msg = JSON.parse(trimmed);
    } catch {
        process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
        }) + '\n');
        return;
    }

    try {
        const reply = remoteUrl
            ? await forwardRemote(msg)
            : await getLocalDispatcher().handleMcpMessage(msg, {
                baseUrl: process.env.BASE_URL || ''
            });

        if (reply !== null && reply !== undefined) {
            process.stdout.write(JSON.stringify(reply) + '\n');
        }
    } catch (err) {
        if (msg.id !== undefined && msg.id !== null) {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: err.message || 'Internal error' }
            }) + '\n');
        }
    }
});

// Keep reference so linter doesn't complain
void originalLog;
