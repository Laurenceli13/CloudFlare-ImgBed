/**
 * Resolve the actual stored file ID from an upload API response.
 * WebDAV PUT must return the real ID when duplicate names were auto-renamed.
 */
export function extractUploadedFileId(uploaded) {
    if (typeof uploaded?.fileId === 'string' && uploaded.fileId) {
        return uploaded.fileId;
    }
    if (!uploaded?.src) return '';
    try {
        const srcUrl = new URL(uploaded.src, 'https://imgbed.invalid');
        const decodedPath = decodeURIComponent(srcUrl.pathname);
        return decodedPath.startsWith('/file/') ? decodedPath.slice('/file/'.length) : '';
    } catch {
        return '';
    }
}
