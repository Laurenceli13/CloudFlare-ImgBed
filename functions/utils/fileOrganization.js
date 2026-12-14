/**
 * File organization helpers shared by upload, listing, trash and lifecycle rules.
 * These fields are intentionally optional so existing KV/D1 records stay compatible.
 */

export const DEFAULT_TRASH_RETENTION_DAYS = 14;
export const MIN_TRASH_RETENTION_DAYS = 7;
export const MAX_TRASH_RETENTION_DAYS = 30;

const MAX_DIRECTORY_POLICIES = 50;
const MAX_POLICY_OPTION_LENGTH = 32;

const SOURCE_APP_PREFIXES = [
    { prefixes: ['muse2api/', 'muse2api-'], label: 'Muse2API' },
    { prefixes: ['dola-pool/', 'dolapool/', 'dola-pool-'], label: 'Dola-Pool' },
    { prefixes: ['open-ai-canvas/', 'open-ai-canvas-staging/', 'open_ai_canvas/', 'canvas/'], label: 'Open AI Canvas' },
];

export const DEFAULT_DIRECTORY_POLICIES = [
    { prefix: 'muse2api/', retention: '90d', enabled: true },
    { prefix: 'dola-pool/', retention: '30d', enabled: true },
    { prefix: 'open-ai-canvas/', retention: '30d', enabled: true },
    { prefix: 'keep/', retention: 'forever', enabled: true },
];

function normalizePathForMatch(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/{2,}/g, '/')
        .toLowerCase();
}

/**
 * Infer the source application from the file path. A caller-provided SourceApp
 * takes precedence, which leaves room for future integrations without migration.
 */
export function inferSourceApp(fileId, metadata = {}) {
    const explicit = typeof metadata?.SourceApp === 'string' ? metadata.SourceApp.trim() : '';
    if (explicit) return explicit;

    const normalized = normalizePathForMatch(fileId);
    for (const mapping of SOURCE_APP_PREFIXES) {
        if (mapping.prefixes.some(prefix => normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix))) {
            return mapping.label;
        }
    }
    return '其他';
}

export function isTrashed(metadata = {}) {
    return Boolean(metadata?.Trash && typeof metadata.Trash === 'object');
}

export function getTrashInfo(metadata = {}) {
    return isTrashed(metadata) ? metadata.Trash : null;
}

/**
 * Mark a file as trashed without deleting its storage object.
 * ExpiresAt becomes the earlier of the original expiry and trash retention,
 * allowing the existing cleanup job to purge it safely.
 */
export function buildTrashedMetadata(metadata = {}, now = Date.now(), retentionDays = DEFAULT_TRASH_RETENTION_DAYS) {
    const days = normalizeTrashRetentionDays(retentionDays);
    const originalExpiresAt = getValidTimestamp(metadata.ExpiresAt);
    const deleteAfter = now + days * 24 * 60 * 60 * 1000;
    const effectiveExpiresAt = originalExpiresAt === null
        ? deleteAfter
        : Math.min(originalExpiresAt, deleteAfter);

    const next = {
        ...metadata,
        Trash: {
            DeletedAt: now,
            DeleteAfter: deleteAfter,
            OriginalExpiresAt: originalExpiresAt,
        },
        ExpiresAt: effectiveExpiresAt,
    };
    return next;
}

/**
 * Restore a trashed record. Returns an error when its original expiry has passed.
 */
export function restoreTrashedMetadata(metadata = {}, now = Date.now()) {
    if (!isTrashed(metadata)) {
        return { metadata: { ...metadata }, restored: false };
    }

    const originalExpiresAt = getValidTimestamp(metadata.Trash.OriginalExpiresAt);
    if (originalExpiresAt !== null && originalExpiresAt <= now) {
        return { error: 'File expired before it could be restored' };
    }
    const deleteAfter = getValidTimestamp(metadata.Trash.DeleteAfter);
    if (deleteAfter !== null && deleteAfter <= now) {
        return { error: 'Trash retention period has expired' };
    }

    const next = { ...metadata };
    delete next.Trash;
    if (originalExpiresAt === null) {
        delete next.ExpiresAt;
    } else {
        next.ExpiresAt = originalExpiresAt;
    }
    return { metadata: next, restored: true };
}

export function normalizeTrashRetentionDays(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < MIN_TRASH_RETENTION_DAYS || number > MAX_TRASH_RETENTION_DAYS) {
        return DEFAULT_TRASH_RETENTION_DAYS;
    }
    return number;
}

export function validateTrashRetentionDays(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < MIN_TRASH_RETENTION_DAYS || number > MAX_TRASH_RETENTION_DAYS) {
        return { error: `trashRetentionDays must be an integer between ${MIN_TRASH_RETENTION_DAYS} and ${MAX_TRASH_RETENTION_DAYS}` };
    }
    return { value: number };
}

export function normalizeDirectoryPolicyPrefix(prefix) {
    let normalized = String(prefix || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/\.\./g, '_')
        .replace(/\/{2,}/g, '/')
        .replace(/^\/+/, '');
    if (!normalized) return '';
    if (!normalized.endsWith('/')) normalized += '/';
    return normalized;
}

export function normalizeDirectoryPolicies(rawPolicies) {
    if (!Array.isArray(rawPolicies)) return [];
    const seen = new Set();
    const policies = [];
    for (const raw of rawPolicies.slice(0, MAX_DIRECTORY_POLICIES)) {
        const prefix = normalizeDirectoryPolicyPrefix(raw?.prefix);
        if (!prefix || seen.has(prefix)) continue;
        const retention = typeof raw?.retention === 'string' ? raw.retention.trim() : '';
        if (!retention) continue;
        seen.add(prefix);
        policies.push({
            prefix,
            retention,
            enabled: raw?.enabled !== false,
        });
    }
    return policies.sort((a, b) => b.prefix.length - a.prefix.length);
}

export function validateDirectoryPolicies(rawPolicies) {
    if (rawPolicies === undefined) return { policies: [] };
    if (!Array.isArray(rawPolicies)) {
        return { error: 'directoryPolicies must be an array' };
    }
    if (rawPolicies.length > MAX_DIRECTORY_POLICIES) {
        return { error: `directoryPolicies allows at most ${MAX_DIRECTORY_POLICIES} rules` };
    }

    const seen = new Set();
    const policies = [];
    for (const raw of rawPolicies) {
        const prefix = normalizeDirectoryPolicyPrefix(raw?.prefix);
        if (!prefix) {
            return { error: 'directoryPolicies.prefix is required' };
        }
        if (seen.has(prefix)) {
            return { error: `Duplicate directory policy prefix: ${prefix}` };
        }
        const retention = typeof raw?.retention === 'string' ? raw.retention.trim() : '';
        if (!retention || retention.length > MAX_POLICY_OPTION_LENGTH) {
            return { error: `Invalid retention for directory policy: ${prefix}` };
        }
        seen.add(prefix);
        policies.push({
            prefix,
            retention,
            enabled: raw?.enabled !== false,
        });
    }

    return { policies: policies.sort((a, b) => b.prefix.length - a.prefix.length) };
}

export function findMatchingDirectoryPolicy(policies, folder) {
    const normalizedFolder = normalizePathForMatch(folder).replace(/\/+$/, '');
    if (!normalizedFolder || !Array.isArray(policies)) return null;

    const sorted = normalizeDirectoryPolicies(policies);
    for (const policy of sorted) {
        if (!policy.enabled) continue;
        const prefix = normalizePathForMatch(policy.prefix).replace(/\/+$/, '');
        if (normalizedFolder === prefix || normalizedFolder.startsWith(prefix + '/')) {
            return policy;
        }
    }
    return null;
}

function getValidTimestamp(value) {
    if (value === null || value === undefined || value === '') return null;
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}
