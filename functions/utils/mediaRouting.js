import { getFileTypeCategory } from './mimeTypes.js';

export const MEDIA_ROUTING_CATEGORIES = ['image', 'video', 'audio', 'file'];
export const ROUTABLE_UPLOAD_CHANNELS = ['telegram', 'cfr2', 's3', 'discord', 'huggingface', 'webdav'];

const MAX_CHANNEL_NAME_LENGTH = 100;
const INTERNAL_UPLOAD_CHANNELS = {
    telegram: 'TelegramNew',
    cfr2: 'CloudflareR2',
    s3: 'S3',
    discord: 'Discord',
    huggingface: 'HuggingFace',
    webdav: 'WebDAV',
    external: 'External',
};

export function createEmptyMediaRouting() {
    return Object.fromEntries(MEDIA_ROUTING_CATEGORIES.map(category => [
        category,
        { channel: '', channelName: '' },
    ]));
}

function normalizeChannelType(value) {
    const channel = String(value || '').trim().toLowerCase();
    return ROUTABLE_UPLOAD_CHANNELS.includes(channel) ? channel : '';
}

function normalizeChannelName(value) {
    return typeof value === 'string' ? value.trim().slice(0, MAX_CHANNEL_NAME_LENGTH) : '';
}

/**
 * Normalize persisted routing data without rejecting the whole config when one
 * legacy or stale rule is malformed. Invalid rules fall back to the upload channel.
 */
export function normalizeMediaRouting(raw) {
    const result = createEmptyMediaRouting();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;

    for (const category of MEDIA_ROUTING_CATEGORIES) {
        const rule = raw[category];
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
        const channel = normalizeChannelType(rule.channel);
        if (!channel) continue;
        result[category] = {
            channel,
            channelName: normalizeChannelName(rule.channelName),
        };
    }
    return result;
}

export function validateMediaRouting(raw) {
    if (raw === undefined) return { config: createEmptyMediaRouting() };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: 'mediaRouting must be an object' };
    }

    const config = createEmptyMediaRouting();
    for (const category of MEDIA_ROUTING_CATEGORIES) {
        const rule = raw[category];
        if (rule === undefined || rule === null) continue;
        if (typeof rule !== 'object' || Array.isArray(rule)) {
            return { error: `mediaRouting.${category} must be an object` };
        }

        const rawChannel = typeof rule.channel === 'string' ? rule.channel.trim().toLowerCase() : '';
        if (rawChannel && !ROUTABLE_UPLOAD_CHANNELS.includes(rawChannel)) {
            return { error: `Unsupported upload channel for ${category}: ${rawChannel}` };
        }
        if (rule.channelName !== undefined && rule.channelName !== null && typeof rule.channelName !== 'string') {
            return { error: `mediaRouting.${category}.channelName must be a string` };
        }

        const channelName = typeof rule.channelName === 'string' ? rule.channelName.trim() : '';
        if (!rawChannel && channelName) {
            return { error: `mediaRouting.${category}.channelName requires a channel` };
        }
        if (channelName.length > MAX_CHANNEL_NAME_LENGTH) {
            return { error: `mediaRouting.${category}.channelName is too long` };
        }

        config[category] = {
            channel: rawChannel,
            channelName: rawChannel ? channelName : '',
        };
    }
    return { config };
}

export function getRouteChannels(uploadConfig, channel) {
    const channels = uploadConfig?.[channel]?.channels;
    if (!Array.isArray(channels)) return [];
    return channels.filter(item => item && item.enabled !== false && typeof item.name === 'string' && item.name);
}

/**
 * Pick the storage channel for one upload. A configured media route takes
 * precedence only when its channel is still configured and enabled.
 */
export function resolveUploadChannelRoute(
    uploadConfig,
    fileType,
    requestedChannel = 'telegram',
    requestedChannelName = ''
) {
    const typeCategory = getFileTypeCategory(fileType);
    const category = typeCategory === 'other' ? 'file' : typeCategory;
    const rawRequested = String(requestedChannel || '').trim().toLowerCase();
    const requested = rawRequested === 'external'
        ? 'external'
        : (normalizeChannelType(rawRequested) || 'telegram');
    const fallbackName = normalizeChannelName(requestedChannelName);

    if (requested === 'external') {
        return { category, channel: 'external', channelName: '', routed: false };
    }

    const rule = normalizeMediaRouting(uploadConfig?.mediaRouting)?.[category];
    if (rule.channel) {
        const channels = getRouteChannels(uploadConfig, rule.channel);
        const namedChannelAvailable = !rule.channelName || channels.some(item => item.name === rule.channelName);
        if (channels.length > 0 && namedChannelAvailable) {
            return {
                category,
                channel: rule.channel,
                channelName: rule.channelName,
                routed: true,
            };
        }
    }

    return {
        category,
        channel: requested,
        channelName: fallbackName,
        routed: false,
    };
}

export function toInternalUploadChannel(channel) {
    return INTERNAL_UPLOAD_CHANNELS[channel] || 'TelegramNew';
}
