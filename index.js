// st-workersai-flux-fix
//
// Fixes the "unnecessary details are provided" error that Cloudflare Workers AI
// returns for some Flux models when SillyTavern's image generation sends fields
// such as height, width, negative_prompt, steps, scale or seed.
//
// How it works (no core files are touched):
//   - Wraps window.fetch and watches only POST /api/sd/workersai/generate.
//   - For models whose name matches the configured pattern (default "flux"),
//     it removes fields that were previously rejected for that model.
//   - If the server still answers with a rejection error, it reads which fields
//     the error names (or strips every optional field when none are named),
//     removes them, and retries automatically. Up to MAX_RETRIES times.
//   - Successful removals are remembered per model in extension_settings, so
//     the next request goes out clean and does not need a retry.
//
// Names used: extension_settings.st_workersai_flux_fix, the wrapped window.fetch,
// the chat-independent slash commands /workersai-flux-status and /workersai-flux-reset,
// and the DOM ids prefixed with "wff_".

import { extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import { saveSettingsDebounced } from '../../../../script.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';

const EXTENSION_KEY = 'st_workersai_flux_fix';
const DISPLAY_NAME = 'Workers AI Flux Fix';
const EXTENSION_FOLDER = 'third-party/st-workersai-flux-fix';
const GENERATE_PATH = '/api/sd/workersai/generate';
const MAX_RETRIES = 6;

/**
 * When the error does not name a field, optional fields are removed one at a time in this order.
 * cfg (scale) and steps come last, so they are only dropped when nothing else fixes the request.
 */
const STRIP_ORDER = ['negative_prompt', 'height', 'width', 'seed', 'steps', 'scale'];

/** Fields the SillyTavern client sends to the workersai endpoint that are not required by every model. */
const OPTIONAL_FIELDS = {
    negative_prompt: ['negative_prompt', 'negative prompt', 'negativeprompt'],
    width: ['width'],
    height: ['height'],
    steps: ['num_steps', 'steps', 'num steps'],
    scale: ['guidance', 'scale', 'cfg'],
    seed: ['seed'],
};

/** Human-readable labels for toasts and the settings panel. */
const FIELD_LABELS = {
    negative_prompt: 'negative prompt',
    width: 'width',
    height: 'height',
    steps: 'steps',
    scale: 'scale',
    seed: 'seed',
};

/** Words that mark an error as "this field should not be sent". Matched case-insensitively. */
const REJECTION_PATTERN = /unnecessary|not (?:needed|required|allowed|supported|recognized|expected)|unexpected|unrecognized|unknown (?:field|parameter|property|input)|additional(?:ly)? propert|extra (?:field|parameter|input)|invalid (?:field|parameter|input|property)/i;

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    model_pattern: 'flux',
    learn: true,
    aggressive: false,
    show_toasts: true,
    learned: {},
});

/** @type {{enabled:boolean, model_pattern:string, learn:boolean, aggressive:boolean, show_toasts:boolean, learned:Record<string,string[]>}} */
let settings;

/** @type {typeof window.fetch | null} */
let originalFetch = null;

function loadSettings() {
    if (!extension_settings[EXTENSION_KEY] || typeof extension_settings[EXTENSION_KEY] !== 'object') {
        extension_settings[EXTENSION_KEY] = {};
    }
    const target = extension_settings[EXTENSION_KEY];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (target[key] === undefined) {
            target[key] = structuredClone(value);
        }
    }
    // Drop learned entries that are not arrays of known field names (protects against hand-edited data).
    const cleaned = {};
    for (const [model, fields] of Object.entries(target.learned || {})) {
        if (!Array.isArray(fields)) continue;
        const valid = fields.filter(f => Object.hasOwn(OPTIONAL_FIELDS, f));
        if (valid.length) cleaned[model] = [...new Set(valid)];
    }
    target.learned = cleaned;
    settings = target;
    return settings;
}

function save() {
    saveSettingsDebounced();
}

function notify(message, kind = 'info') {
    console.info(`[${DISPLAY_NAME}] ${message}`);
    if (!settings.show_toasts) return;
    try {
        const toast = globalThis.toastr;
        if (toast && typeof toast[kind] === 'function') {
            toast[kind](message, DISPLAY_NAME);
        }
    } catch {
        // Notifications are optional; never let them break a generation.
    }
}

/**
 * Checks whether a model name matches the configured pattern. A pattern that
 * is not a valid regular expression falls back to a case-insensitive substring match.
 * @param {string} model
 * @returns {boolean}
 */
export function modelMatches(model) {
    if (!model) return false;
    const pattern = String(settings.model_pattern || '').trim();
    if (!pattern) return false;
    try {
        return new RegExp(pattern, 'i').test(model);
    } catch {
        return model.toLowerCase().includes(pattern.toLowerCase());
    }
}

/**
 * Reads an error body and returns the optional fields it says should not be sent.
 * Returns null when the error is not a "field not allowed" error.
 * @param {string} text Response body from the server
 * @param {Record<string, any>} payload The request payload that was rejected
 * @returns {string[]|null}
 */
export function detectRejectedFields(text, payload) {
    if (!text || !REJECTION_PATTERN.test(text)) {
        return null;
    }
    const lower = text.toLowerCase();
    const named = Object.keys(OPTIONAL_FIELDS).filter(field =>
        OPTIONAL_FIELDS[field].some(alias => lower.includes(alias)) && payload[field] !== undefined,
    );
    if (named.length) {
        return named;
    }
    // Nothing named: remove only the next field in STRIP_ORDER that is still being sent.
    const next = STRIP_ORDER.find(field => payload[field] !== undefined);
    return next ? [next] : null;
}

/**
 * Removes the given fields from a payload. Returns the fields that were actually present.
 * @param {Record<string, any>} payload
 * @param {string[]} fields
 * @returns {string[]}
 */
function stripFields(payload, fields) {
    const removed = [];
    for (const field of fields) {
        if (payload[field] !== undefined) {
            delete payload[field];
            removed.push(field);
        }
    }
    return removed;
}

/** @param {string} model */
function getLearned(model) {
    return Array.isArray(settings.learned[model]) ? settings.learned[model] : [];
}

/** @param {string} model @param {string[]} fields */
function rememberRejections(model, fields) {
    if (!settings.learn || !fields.length) return;
    const merged = new Set([...getLearned(model), ...fields]);
    settings.learned[model] = [...merged];
    save();
    refreshSettingsPanel();
}

function isWorkersGenerateRequest(input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    const method = String(init?.method || 'GET').toUpperCase();
    return method === 'POST' && url.includes(GENERATE_PATH) && typeof init?.body === 'string';
}

/** @type {null | {model: string, status: number, sent: Record<string, any>, preStripped: string[], removed: string[], error: string}} */
let lastRequest = null;

/** Describes a payload for the panel. The prompt is shown as a length, not as text. */
function summarize(payload) {
    const out = {};
    for (const [key, value] of Object.entries(payload)) {
        out[key] = key === 'prompt' ? `${String(value ?? '').length} characters` : value;
    }
    return out;
}

/**
 * The patched fetch. Everything except the Workers AI generate call passes straight through.
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
async function patchedFetch(input, init) {
    if (!originalFetch) {
        return fetch(input, init);
    }
    if (!settings?.enabled || !isWorkersGenerateRequest(input, init)) {
        return originalFetch(input, init);
    }

    let payload;
    try {
        payload = JSON.parse(/** @type {string} */ (init.body));
    } catch {
        return originalFetch(input, init);
    }

    const model = String(payload?.model || '');
    if (!modelMatches(model)) {
        return originalFetch(input, init);
    }

    // Proactive: strip what we already know this model rejects, or every optional field in aggressive mode.
    const known = settings.aggressive ? Object.keys(OPTIONAL_FIELDS) : getLearned(model);
    const preStripped = stripFields(payload, known);

    const removedNow = [];
    let response = await originalFetch(input, withBody(init, payload));

    for (let attempt = 1; attempt <= MAX_RETRIES && !response.ok; attempt++) {
        let text = '';
        try {
            text = await response.clone().text();
        } catch {
            break;
        }

        const rejected = detectRejectedFields(text, payload);
        if (!rejected) {
            // Not a field rejection (bad key, bad model, network error). Hand the original error back unchanged.
            break;
        }

        const stripped = stripFields(payload, rejected);
        if (!stripped.length) {
            break;
        }

        removedNow.push(...stripped);
        console.warn(`[${DISPLAY_NAME}] ${model} rejected ${stripped.join(', ')}. Retrying without them (attempt ${attempt}).`);
        response = await originalFetch(input, withBody(init, payload));
    }

    const removed = [...new Set(removedNow)];
    const errorText = response.ok ? '' : await response.clone().text().catch(() => '');
    lastRequest = {
        model,
        status: response.status,
        sent: summarize(payload),
        preStripped,
        removed,
        error: errorText.slice(0, 300),
    };

    if (response.ok && removed.length) {
        rememberRejections(model, removed);
        const labels = removed.map(f => FIELD_LABELS[f] || f).join(', ');
        notify(`${model} does not accept ${labels}. Sent without ${removed.length > 1 ? 'them' : 'it'}. Future requests will skip ${removed.length > 1 ? 'them' : 'it'}.`, 'info');
    }
    renderLast();

    return response;
}

/**
 * @param {RequestInit} init
 * @param {Record<string, any>} payload
 * @returns {RequestInit}
 */
function withBody(init, payload) {
    return { ...init, body: JSON.stringify(payload) };
}

function installFetchPatch() {
    if (window.__stWorkersAiFluxFixInstalled) return;
    window.__stWorkersAiFluxFixInstalled = true;
    originalFetch = window.fetch.bind(window);
    window.fetch = patchedFetch;
}

/**
 * Human-readable summary of what is currently remembered.
 * @returns {string}
 */
function describeLearned() {
    const entries = Object.entries(settings.learned);
    if (!entries.length) return 'Nothing learned yet.';
    return entries.map(([model, fields]) => `${model}: ${fields.map(f => FIELD_LABELS[f] || f).join(', ')}`).join(' | ');
}

function resetLearned() {
    settings.learned = {};
    save();
    refreshSettingsPanel();
}

/** Shows the most recent request for a matching model, so you can see what was actually sent. */
function renderLast() {
    const box = $('#wff_last');
    if (!box.length) return;
    if (!lastRequest) {
        box.text('No request yet for a matching model.');
        return;
    }
    const sentLines = Object.entries(lastRequest.sent).map(([key, value]) => {
        const shown = typeof value === 'object' ? JSON.stringify(value) : String(value);
        return `  ${key}: ${shown}`;
    });
    const lines = [
        `model: ${lastRequest.model}`,
        `status: ${lastRequest.status}${lastRequest.status === 200 ? ' (ok)' : ''}`,
        'sent:',
        ...sentLines,
        `left out before sending (learned): ${lastRequest.preStripped.length ? lastRequest.preStripped.map(f => FIELD_LABELS[f] || f).join(', ') : 'none'}`,
        `removed after an error: ${lastRequest.removed.length ? lastRequest.removed.map(f => FIELD_LABELS[f] || f).join(', ') : 'none'}`,
    ];
    if (lastRequest.error) lines.push(`error: ${lastRequest.error}`);
    box.text(lines.join('\n'));
}

function refreshSettingsPanel() {
    const $root = $('#wff_settings');
    if (!$root.length) return;
    $('#wff_enabled').prop('checked', !!settings.enabled);
    $('#wff_model_pattern').val(settings.model_pattern);
    $('#wff_learn').prop('checked', !!settings.learn);
    $('#wff_aggressive').prop('checked', !!settings.aggressive);
    $('#wff_toasts').prop('checked', !!settings.show_toasts);

    const list = $('#wff_learned_list').empty();
    const entries = Object.entries(settings.learned);
    if (!entries.length) {
        list.append('<li class="wff-empty">No fields learned yet. The first rejected request will teach the extension.</li>');
    } else {
        for (const [model, fields] of entries) {
            const li = $('<li></li>');
            li.append($('<code></code>').text(model));
            li.append(document.createTextNode(' skips: '));
            li.append($('<span class="wff-fields"></span>').text(fields.map(f => FIELD_LABELS[f] || f).join(', ')));
            list.append(li);
        }
    }
    $('#wff_status').text(settings.enabled ? 'Active' : 'Paused').toggleClass('wff-on', !!settings.enabled).toggleClass('wff-off', !settings.enabled);
}

/**
 * Shows which fields would be left out for the current Stable Diffusion model.
 * Uses the model chosen in the Image Generation panel, if any.
 */
function previewCurrentModel() {
    const model = String(extension_settings?.sd?.model || '');
    const out = $('#wff_preview');
    if (!model) {
        out.text('Pick a Workers AI model in the Image Generation panel first.');
        return;
    }
    if (!modelMatches(model)) {
        out.text(`${model} does not match the pattern "${settings.model_pattern}". Requests are sent unchanged.`);
        return;
    }
    const known = settings.aggressive ? Object.keys(OPTIONAL_FIELDS) : getLearned(model);
    out.text(known.length
        ? `${model}: will leave out ${known.map(f => FIELD_LABELS[f] || f).join(', ')}.`
        : `${model}: nothing known yet. If the server rejects a field, it is removed on the retry.`);
}

function bindSettingsPanel() {
    $('#wff_enabled').on('change', function () {
        settings.enabled = !!$(this).prop('checked');
        save();
        refreshSettingsPanel();
    });
    $('#wff_model_pattern').on('input', function () {
        settings.model_pattern = String($(this).val() || '').trim();
        save();
    });
    $('#wff_learn').on('change', function () {
        settings.learn = !!$(this).prop('checked');
        save();
    });
    $('#wff_aggressive').on('change', function () {
        settings.aggressive = !!$(this).prop('checked');
        save();
        previewCurrentModel();
    });
    $('#wff_toasts').on('change', function () {
        settings.show_toasts = !!$(this).prop('checked');
        save();
    });
    $('#wff_reset').on('click', () => {
        resetLearned();
        previewCurrentModel();
        notify('Learned fields cleared.', 'success');
    });
    $('#wff_preview_btn').on('click', previewCurrentModel);
    renderLast();
}

function registerCommands() {
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'workersai-flux-status',
        callback: async () => describeLearned(),
        helpString: 'Shows which optional fields the Workers AI Flux Fix extension has learned to leave out for each model.',
        returns: 'a summary string',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'workersai-flux-reset',
        callback: async () => {
            resetLearned();
            return 'Workers AI Flux Fix: learned fields cleared.';
        },
        helpString: 'Clears every field the Workers AI Flux Fix extension has learned to leave out.',
        returns: 'a confirmation string',
    }));
}

async function addSettingsPanel() {
    try {
        const html = await renderExtensionTemplateAsync(EXTENSION_FOLDER, 'settings', {});
        $('#extensions_settings2').append(html);
        bindSettingsPanel();
        refreshSettingsPanel();
        previewCurrentModel();
    } catch (error) {
        console.error(`[${DISPLAY_NAME}] Could not render settings panel.`, error);
    }
}

/**
 * Entry point. SillyTavern calls this when the extension is activated.
 */
export async function init() {
    loadSettings();
    installFetchPatch();
    registerCommands();
    await addSettingsPanel();
    console.info(`[${DISPLAY_NAME}] ready. Pattern: ${settings.model_pattern}`);
}

// Exported for the test harness and for other extensions that want the same detection.
export const __test__ = { OPTIONAL_FIELDS, REJECTION_PATTERN, stripFields, patchedFetch };
