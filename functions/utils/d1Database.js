/**
 * D1 数据库操作工具类
 */

class D1Database {
    constructor(db) {
        this.db = db;
    }
}

// D1 的 LIKE 模式最多 50 字节；按 Unicode 码点计算前缀范围，保持字面匹配并使用主键索引。
function getPrefixUpperBound(prefix) {
    const chars = Array.from(prefix);
    while (chars.length) {
        const last = chars.pop().codePointAt(0);
        if (last < 0x10ffff) {
            return chars.join('') + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
        }
    }
    return null;
}

const EFFECTIVE_DIRECTORY_SQL =
    "CASE WHEN COALESCE(json_extract(metadata, '$.Directory'), '') <> '' " +
    "THEN json_extract(metadata, '$.Directory') " +
    "ELSE substr(id, 1, length(rtrim(id, replace(id, '/', '')))) END";
const TAGS_ARRAY_SQL =
    "CASE WHEN json_type(metadata, '$.Tags') = 'array' THEN json_extract(metadata, '$.Tags') ELSE '[]' END";
const NORMALIZED_ID_SQL = "replace(lower(ltrim(id, '/')), '//', '/')";
const BLOCKED_FILE_SQL =
    "(COALESCE(list_type, '') = 'Block' OR (COALESCE(label, '') = 'adult' AND COALESCE(list_type, '') <> 'White'))";
const SOURCE_APP_GROUPS = [
    { label: 'Muse2API', prefixes: ['muse2api/', 'muse2api-'] },
    { label: 'Dola-Pool', prefixes: ['dola-pool/', 'dolapool/', 'dola-pool-'] },
    { label: 'Open AI Canvas', prefixes: ['open-ai-canvas/', 'open-ai-canvas-staging/', 'open_ai_canvas/', 'canvas/'] },
];

function buildSourceGroupSql(prefixes) {
    const parts = [];
    const params = [];
    for (const prefix of prefixes) {
        parts.push(`substr(${NORMALIZED_ID_SQL}, 1, length(?)) = ?`);
        params.push(prefix, prefix);
        if (prefix.endsWith('/')) {
            parts.push(`${NORMALIZED_ID_SQL} = ?`);
            params.push(prefix.slice(0, -1));
        }
    }
    return { sql: `(${parts.join(' OR ')})`, params };
}

function buildSourceAppSql(labels) {
    if (!labels.length) return null;
    const explicit = "trim(COALESCE(json_extract(metadata, '$.SourceApp'), ''))";
    const known = SOURCE_APP_GROUPS.map(group => ({
        label: group.label,
        ...buildSourceGroupSql(group.prefixes),
    }));
    const knownAll = {
        sql: `(${known.map(group => group.sql).join(' OR ')})`,
        params: known.flatMap(group => group.params),
    };
    const parts = [];
    const params = [];

    for (const label of labels) {
        const knownGroup = known.find(group => group.label === label);
        if (label === '其他') {
            parts.push(`(${explicit} = ? OR (${explicit} = '' AND NOT ${knownAll.sql}))`);
            params.push(label, ...knownAll.params);
        } else if (knownGroup) {
            parts.push(`(${explicit} = ? OR (${explicit} = '' AND ${knownGroup.sql}))`);
            params.push(label, ...knownGroup.params);
        } else {
            parts.push(`${explicit} = ?`);
            params.push(label);
        }
    }

    return { sql: `(${parts.join(' OR ')})`, params };
}

// ==================== 文件操作 ====================

/**
 * 保存文件记录 (替代 KV.put)
 */
D1Database.prototype.putFile = function(fileId, value, options) {
    value = value || '';
    options = options || {};
    var metadata = options.metadata || {};
    
    // 从metadata中提取字段用于索引
    var extractedFields = this.extractMetadataFields(metadata);
    
    var stmt = this.db.prepare(
        'INSERT OR REPLACE INTO files (' +
        'id, value, metadata, file_name, file_type, file_size, ' +
        'upload_ip, upload_address, list_type, timestamp, ' +
        'label, directory, channel, channel_name, ' +
        'tg_file_id, tg_chat_id, tg_bot_token, is_chunked' +
        ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    
    return stmt.bind(
        fileId,
        value,
        JSON.stringify(metadata),
        extractedFields.fileName,
        extractedFields.fileType,
        extractedFields.fileSize,
        extractedFields.uploadIP,
        extractedFields.uploadAddress,
        extractedFields.listType,
        extractedFields.timestamp,
        extractedFields.label,
        extractedFields.directory,
        extractedFields.channel,
        extractedFields.channelName,
        extractedFields.tgFileId,
        extractedFields.tgChatId,
        extractedFields.tgBotToken,
        extractedFields.isChunked
    ).run();
};

/**
 * 获取文件记录 (替代 KV.get)
 */
D1Database.prototype.getFile = function(fileId) {
    var self = this;
    var stmt = this.db.prepare('SELECT * FROM files WHERE id = ?');
    return stmt.bind(fileId).first().then(function(result) {
        if (!result) return null;
        
        return {
            value: result.value,
            metadata: JSON.parse(result.metadata || '{}')
        };
    });
};

/**
 * 获取文件记录包含元数据 (替代 KV.getWithMetadata)
 */
D1Database.prototype.getFileWithMetadata = function(fileId) {
    return this.getFile(fileId);
};

/**
 * 删除文件记录 (替代 KV.delete)
 */
D1Database.prototype.deleteFile = function(fileId) {
    var stmt = this.db.prepare('DELETE FROM files WHERE id = ?');
    return stmt.bind(fileId).run();
};

// 一次更新路径和元数据，目标主键已存在时保留两边的记录。
D1Database.prototype.moveFile = async function(fileId, newFileId, value, metadata) {
    const result = await this.db.prepare(
        'UPDATE OR IGNORE files SET id = ?, metadata = ?, directory = ?, tg_bot_token = NULL WHERE id = ? AND value IS ?'
    ).bind(newFileId, JSON.stringify(metadata), metadata.Directory, fileId, value).run();
    return result.meta.changes > 0;
};

/**
 * 列出文件 (替代 KV.list)
 */
D1Database.prototype.listFiles = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var limit = options.limit || 1000;
    var cursor = options.cursor || null;
    
    var query = 'SELECT id, metadata FROM files';
    var params = [];
    
    if (prefix) {
        query += ' WHERE id >= ?';
        params.push(prefix);
        const upper = getPrefixUpperBound(prefix);
        if (upper !== null) {
            query += ' AND id < ?';
            params.push(upper);
        }
    }
    
    if (cursor) {
        query += prefix ? ' AND' : ' WHERE';
        query += ' id > ?';
        params.push(cursor);
    }
    
    query += ' ORDER BY id LIMIT ?';
    params.push(limit + 1);
    
    var stmt = this.db.prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        var hasMore = results.length > limit;
        if (hasMore) {
            results.pop();
        }

        var keys = results.map(function(row) {
            return {
                name: row.id,
                metadata: JSON.parse(row.metadata || '{}')
            };
        });
        
        return {
            keys: keys,
            cursor: hasMore && keys.length > 0 ? keys[keys.length - 1].name : null,
            list_complete: !hasMore
        };
    });
};

/**
 * 通用查询，返回结果行数组
 */
D1Database.prototype.query = function(sql, params = []) {
    return this.db.prepare(sql).bind(...params).all().then(function(response) {
        return response.results || [];
    });
};

/**
 * D1 模式直接从 files 表筛选、排序、分页，避免加载和重写整份 JSON 索引
 */
D1Database.prototype.queryFileIndex = async function(options = {}) {
    const where = [];
    const params = [];
    const directory = options.directory || '';
    const dirPrefix = directory === '' || directory.endsWith('/') ? directory : directory + '/';
    const trash = Boolean(options.trash);

    where.push(trash
        ? "COALESCE(json_type(metadata, '$.Trash'), '') = 'object'"
        : "COALESCE(json_type(metadata, '$.Trash'), '') <> 'object'");

    const sourceApp = buildSourceAppSql(options.sourceApp || []);
    if (sourceApp) {
        where.push(sourceApp.sql);
        params.push(...sourceApp.params);
    }

    const expiryFilters = (options.expiry || []).filter(Boolean);
    if (expiryFilters.length) {
        const now = Date.now();
        const soonCutoff = now + 7 * 24 * 60 * 60 * 1000;
        const parts = [];
        const expiryParams = [];
        for (const filter of expiryFilters) {
            if (filter === 'expired') {
                parts.push("CAST(json_extract(metadata, '$.ExpiresAt') AS REAL) <= ?");
                expiryParams.push(now);
            } else if (filter === 'soon') {
                parts.push("(CAST(json_extract(metadata, '$.ExpiresAt') AS REAL) > ? AND CAST(json_extract(metadata, '$.ExpiresAt') AS REAL) <= ?)");
                expiryParams.push(now, soonCutoff);
            }
        }
        if (parts.length) {
            where.push(`(${parts.join(' OR ')})`);
            params.push(...expiryParams);
        } else {
            where.push('0 = 1');
        }
    }

    const minSizeMB = Number(options.minSize);
    if (Number.isFinite(minSizeMB) && minSizeMB > 0) {
        where.push(
            '(CASE WHEN CAST(json_extract(metadata, \'$.FileSizeBytes\') AS REAL) > 0 ' +
            'THEN CAST(json_extract(metadata, \'$.FileSizeBytes\') AS REAL) ELSE CAST(json_extract(metadata, \'$.FileSize\') AS REAL) * 1048576 END) >= ?'
        );
        params.push(minSizeMB * 1024 * 1024);
    }

    if (options.untagged) {
        where.push(`NOT EXISTS (SELECT 1 FROM json_each(${TAGS_ARRAY_SQL}) jt)`);
    }

    if (directory) {
        where.push(
            `(substr((${EFFECTIVE_DIRECTORY_SQL}), 1, length(?)) = ? OR COALESCE(json_extract(metadata, '$.Directory'), '') = ?)`
        );
        params.push(dirPrefix, dirPrefix, directory);
    }

    const channels = (options.channel || []).map(value => String(value).toLowerCase());
    if (channels.length) {
        where.push(`lower(COALESCE(channel, '')) IN (${channels.map(() => '?').join(', ')})`);
        params.push(...channels);
    }

    const listTypes = options.listType || [];
    if (listTypes.length) {
        const parts = [];
        const listTypeParams = [];
        for (const value of listTypes) {
            if (value === 'None') {
                parts.push("COALESCE(list_type, '') IN ('', 'None')");
            } else {
                parts.push('list_type = ?');
                listTypeParams.push(value);
            }
        }
        where.push(`(${parts.join(' OR ')})`);
        params.push(...listTypeParams);
    }

    const accessStatuses = options.accessStatus || [];
    if (accessStatuses.length) {
        const parts = [];
        for (const value of accessStatuses) {
            if (value === 'normal') parts.push(`NOT ${BLOCKED_FILE_SQL}`);
            if (value === 'blocked') parts.push(BLOCKED_FILE_SQL);
        }
        where.push(parts.length ? `(${parts.join(' OR ')})` : '0 = 1');
    }

    const labels = options.label || [];
    if (labels.length) {
        const parts = [];
        const labelParams = [];
        for (const value of labels) {
            if (value === 'normal') {
                parts.push("COALESCE(label, '') IN ('', 'None', 'everyone')");
            } else {
                parts.push('label = ?');
                labelParams.push(value);
            }
        }
        where.push(`(${parts.join(' OR ')})`);
        params.push(...labelParams);
    }

    const fileTypes = options.fileType || [];
    if (fileTypes.length) {
        const parts = [];
        for (const value of fileTypes) {
            if (value === 'image') parts.push("instr(lower(COALESCE(file_type, '')), 'image/') = 1");
            if (value === 'video') parts.push("instr(lower(COALESCE(file_type, '')), 'video/') = 1");
            if (value === 'audio') parts.push("instr(lower(COALESCE(file_type, '')), 'audio/') = 1");
            if (value === 'other') {
                parts.push(
                    "(instr(lower(COALESCE(file_type, '')), 'image/') <> 1 AND " +
                    "instr(lower(COALESCE(file_type, '')), 'video/') <> 1 AND " +
                    "instr(lower(COALESCE(file_type, '')), 'audio/') <> 1)"
                );
            }
        }
        where.push(parts.length ? `(${parts.join(' OR ')})` : '0 = 1');
    }

    const channelNames = options.channelName || [];
    if (channelNames.length) {
        const parts = [];
        const channelNameParams = [];
        for (const value of channelNames) {
            const separator = value.indexOf(':');
            if (separator >= 0) {
                parts.push('(channel = ? AND channel_name = ?)');
                channelNameParams.push(value.slice(0, separator), value.slice(separator + 1));
            } else {
                parts.push('channel_name = ?');
                channelNameParams.push(value);
            }
        }
        where.push(`(${parts.join(' OR ')})`);
        params.push(...channelNameParams);
    }

    for (const rawTag of options.includeTags || []) {
        where.push(
            `EXISTS (SELECT 1 FROM json_each(${TAGS_ARRAY_SQL}) jt WHERE lower(CAST(jt.value AS TEXT)) = ?)`
        );
        params.push(String(rawTag).toLowerCase());
    }
    for (const rawTag of options.excludeTags || []) {
        where.push(
            `NOT EXISTS (SELECT 1 FROM json_each(${TAGS_ARRAY_SQL}) jt WHERE lower(CAST(jt.value AS TEXT)) = ?)`
        );
        params.push(String(rawTag).toLowerCase());
    }

    const search = String(options.search || '').trim().toLowerCase();
    if (search) {
        where.push("(instr(lower(COALESCE(file_name, '')), ?) > 0 OR instr(lower(id), ?) > 0)");
        params.push(search, search);
    }

    const baseWhere = where.join(' AND ') || '1 = 1';
    const countRows = await this.query(
        'SELECT COUNT(*) AS totalCount, ' +
        `COALESCE(SUM(CASE WHEN (${EFFECTIVE_DIRECTORY_SQL}) = ? THEN 1 ELSE 0 END), 0) AS directFileCount ` +
        `FROM files WHERE ${baseWhere}`,
        [dirPrefix, ...params]
    );
    const totalCount = Number(countRows[0]?.totalCount || 0);
    const directFileCount = Number(countRows[0]?.directFileCount || 0);

    if (options.countOnly) {
        return {
            files: [],
            directories: [],
            totalCount,
            directFileCount,
            directFolderCount: 0,
            returnedCount: 0,
            indexLastUpdated: Date.now(),
            isIndexedResponse: true,
            success: true,
        };
    }

    const directoryRows = await this.query(
        `SELECT DISTINCT (${EFFECTIVE_DIRECTORY_SQL}) AS effectiveDir FROM files WHERE ${baseWhere}`,
        params
    );
    const directories = new Set();
    for (const row of directoryRows) {
        const fileDir = row.effectiveDir || '';
        if (!fileDir || !fileDir.startsWith(dirPrefix)) continue;
        const relativePath = fileDir.substring(dirPrefix.length);
        const firstSlashIndex = relativePath.indexOf('/');
        if (firstSlashIndex !== -1) {
            directories.add(dirPrefix + relativePath.substring(0, firstSlashIndex));
        }
    }

    const pageWhere = [...where];
    const pageParams = [...params];
    if (!options.includeSubdirFiles) {
        pageWhere.push(`(${EFFECTIVE_DIRECTORY_SQL}) = ?`);
        pageParams.push(dirPrefix);
    }
    let sql = `SELECT id, metadata FROM files WHERE ${pageWhere.join(' AND ') || '1 = 1'} ` +
        'ORDER BY COALESCE(timestamp, 0) DESC, id DESC';
    const requestedCount = Number(options.count);
    if (requestedCount !== -1) {
        sql += ' LIMIT ? OFFSET ?';
        pageParams.push(Math.max(1, Number.isFinite(requestedCount) ? requestedCount : 50), Math.max(0, Number(options.start) || 0));
    }
    const rows = await this.query(sql, pageParams);
    const files = rows.map(row => ({
        id: row.id,
        metadata: JSON.parse(row.metadata || '{}'),
    }));

    return {
        files,
        directories: Array.from(directories).sort(),
        totalCount,
        directFileCount,
        directFolderCount: directories.size,
        returnedCount: files.length,
        indexLastUpdated: Date.now(),
        isIndexedResponse: true,
        success: true,
    };
};

/**
 * D1 模式统计索引元数据，供渠道容量检查使用
 */
D1Database.prototype.getIndexMetaStats = async function() {
    const summaryRows = await this.query(
        'SELECT COUNT(*) AS totalCount, ' +
        "COALESCE(SUM(CAST(json_extract(metadata, '$.FileSize') AS REAL)), 0) AS totalSizeMB, " +
        'COALESCE(MAX(timestamp), 0) AS lastUpdated FROM files'
    );
    const channelRows = await this.query(
        "SELECT channel_name, COUNT(*) AS fileCount, " +
        "COALESCE(SUM(CAST(json_extract(metadata, '$.FileSize') AS REAL)), 0) AS usedMB " +
        "FROM files WHERE COALESCE(channel_name, '') <> '' GROUP BY channel_name"
    );
    const summary = summaryRows[0] || {};
    const channelStats = {};
    for (const row of channelRows) {
        channelStats[row.channel_name] = {
            usedMB: Number(row.usedMB || 0),
            fileCount: Number(row.fileCount || 0),
        };
    }
    return {
        totalCount: Number(summary.totalCount || 0),
        totalSizeMB: Math.round(Number(summary.totalSizeMB || 0) * 100) / 100,
        channelStats,
        lastUpdated: Number(summary.lastUpdated || 0),
    };
};

/**
 * D1 模式列出所有有效目录，供目录树使用
 */
D1Database.prototype.listDistinctDirectories = function() {
    return this.query(
        `SELECT DISTINCT (${EFFECTIVE_DIRECTORY_SQL}) AS directory FROM files ` +
        "WHERE COALESCE(json_type(metadata, '$.Trash'), '') <> 'object'"
    ).then(rows => rows.map(row => row.directory).filter(Boolean));
};

/**
 * 列出已到期的文件，按到期时间升序；跳过删除失败后仍在等待重试的文件
 * 条件必须与 idx_files_expires 的表达式一致才能走索引，只读取已到期的行
 */
D1Database.prototype.listExpiredFiles = function(now, limit) {
    var stmt = this.db.prepare(
        "SELECT id, value, metadata FROM files WHERE json_extract(metadata, '$.ExpiresAt') <= ? " +
        "AND COALESCE(json_extract(metadata, '$.ExpiryCleanupRetryAt'), 0) <= ? " +
        "ORDER BY json_extract(metadata, '$.ExpiresAt') LIMIT ?"
    );
    return stmt.bind(now, now, limit).all().then(function(response) {
        return (response.results || []).map(function(row) {
            return {
                id: row.id,
                value: row.value,
                metadata: JSON.parse(row.metadata || '{}')
            };
        });
    });
};

/**
 * 仅当记录仍是确认时的版本（到期时间和上传时间都相同）才删除（有效期清理用），返回是否已删除
 * 记录在清理期间被续期、改为永久或被同名上传替换时保留
 */
D1Database.prototype.deleteExpiredFileIfUnchanged = function(fileId, expiresAt, timeStamp) {
    var stmt = this.db.prepare(
        "DELETE FROM files WHERE id = ? AND json_extract(metadata, '$.ExpiresAt') = ? " +
        "AND json_extract(metadata, '$.TimeStamp') IS ?"
    );
    return stmt.bind(fileId, expiresAt, timeStamp === undefined ? null : timeStamp).run().then(function(result) {
        return Boolean(result && result.meta && result.meta.changes > 0);
    });
};

/**
 * 删除失败的到期文件推迟到 retryAt 再处理，避免持续失败的文件一直占据每次清理的批次
 * 只在记录仍是确认时的版本（到期时间和上传时间相同）时写入
 */
D1Database.prototype.deferExpiredFileCleanup = function(fileId, expiresAt, timeStamp, retryAt) {
    var stmt = this.db.prepare(
        "UPDATE files SET metadata = json_set(metadata, '$.ExpiryCleanupRetryAt', ?) " +
        "WHERE id = ? AND json_extract(metadata, '$.ExpiresAt') = ? AND json_extract(metadata, '$.TimeStamp') IS ?"
    );
    return stmt.bind(retryAt, fileId, expiresAt, timeStamp === undefined ? null : timeStamp).run();
};

/**
 * 统计当前可以清理的文件数：已到期，且不在删除失败后的重试等待中（条件与 listExpiredFiles 一致）
 */
D1Database.prototype.countExpiredFiles = function(now) {
    var stmt = this.db.prepare(
        "SELECT COUNT(*) AS count FROM files WHERE json_extract(metadata, '$.ExpiresAt') <= ? " +
        "AND COALESCE(json_extract(metadata, '$.ExpiryCleanupRetryAt'), 0) <= ?"
    );
    return stmt.bind(now, now).first().then(function(result) {
        return result ? Number(result.count) : 0;
    });
};

// ==================== 设置操作 ====================

/**
 * 保存设置 (替代 KV.put)
 */
D1Database.prototype.putSetting = function(key, value, category) {
    if (!category && key.startsWith('manage@sysConfig@')) {
        category = key.split('@')[2];
    }
    
    var stmt = this.db.prepare(
        'INSERT OR REPLACE INTO settings (key, value, category) VALUES (?, ?, ?)'
    );
    
    return stmt.bind(key, value, category).run();
};

/**
 * 获取设置 (替代 KV.get)
 */
D1Database.prototype.getSetting = function(key) {
    var stmt = this.db.prepare('SELECT value FROM settings WHERE key = ?');
    return stmt.bind(key).first().then(function(result) {
        return result ? result.value : null;
    });
};

/**
 * 删除设置 (替代 KV.delete)
 */
D1Database.prototype.deleteSetting = function(key) {
    var stmt = this.db.prepare('DELETE FROM settings WHERE key = ?');
    return stmt.bind(key).run();
};

/**
 * 列出设置 (替代 KV.list)
 */
D1Database.prototype.listSettings = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var limit = options.limit || 1000;
    var cursor = options.cursor || null;

    var query = 'SELECT key, value FROM settings';
    var params = [];

    if (prefix) {
        query += ' WHERE key >= ?';
        params.push(prefix);
        const upper = getPrefixUpperBound(prefix);
        if (upper !== null) {
            query += ' AND key < ?';
            params.push(upper);
        }
    }

    // 与 listFiles 一致返回 cursor，否则超过 limit 的键（如大量会话）会让后面的设置永远读不到
    if (cursor) {
        query += prefix ? ' AND' : ' WHERE';
        query += ' key > ?';
        params.push(cursor);
    }

    query += ' ORDER BY key LIMIT ?';
    params.push(limit + 1);

    var stmt = this.db.prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        var hasMore = results.length > limit;
        if (hasMore) {
            results.pop();
        }

        var keys = results.map(function(row) {
            return {
                name: row.key,
                value: row.value
            };
        });

        return {
            keys: keys,
            cursor: hasMore && keys.length > 0 ? keys[keys.length - 1].name : null,
            list_complete: !hasMore
        };
    });
};

// ==================== 索引操作 ====================

/**
 * 保存索引操作记录
 */
D1Database.prototype.putIndexOperation = function(operationId, operation) {
    var stmt = this.db.prepare(
        'INSERT OR REPLACE INTO index_operations (id, type, timestamp, data) VALUES (?, ?, ?, ?)'
    );
    
    return stmt.bind(
        operationId,
        operation.type,
        operation.timestamp,
        JSON.stringify(operation.data)
    ).run();
};

/**
 * 获取索引操作记录
 */
D1Database.prototype.getIndexOperation = function(operationId) {
    var stmt = this.db.prepare('SELECT * FROM index_operations WHERE id = ?');
    return stmt.bind(operationId).first().then(function(result) {
        if (!result) return null;
        
        return {
            type: result.type,
            timestamp: result.timestamp,
            data: JSON.parse(result.data)
        };
    });
};

/**
 * 删除索引操作记录
 */
D1Database.prototype.deleteIndexOperation = function(operationId) {
    var stmt = this.db.prepare('DELETE FROM index_operations WHERE id = ?');
    return stmt.bind(operationId).run();
};

D1Database.prototype.deleteIndexOperations = async function(ids) {
    const placeholders = ids.map(() => '?').join(',');
    await this.db.prepare('DELETE FROM index_operations WHERE id IN (' + placeholders + ')').bind(...ids).run();
};

/**
 * 列出索引操作记录
 */
D1Database.prototype.listIndexOperations = function(options) {
    options = options || {};
    var limit = options.limit || 1000;
    var processed = options.processed;
    
    var query = 'SELECT * FROM index_operations';
    var params = [];
    
    if (processed !== null && processed !== undefined) {
        query += ' WHERE processed = ?';
        params.push(processed);
    }
    
    query += ' ORDER BY timestamp, id LIMIT ?';
    params.push(limit);
    
    var stmt = this.db.prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        return results.map(function(row) {
            return {
                id: row.id,
                type: row.type,
                timestamp: row.timestamp,
                data: JSON.parse(row.data),
                processed: row.processed
            };
        });
    });
};

// ==================== 工具方法 ====================

/**
 * 从metadata中提取字段用于索引
 */
D1Database.prototype.extractMetadataFields = function(metadata) {
    return {
        fileName: metadata.FileName || null,
        fileType: metadata.FileType || null,
        fileSize: metadata.FileSize || null,
        uploadIP: metadata.UploadIP || null,
        uploadAddress: metadata.UploadAddress || null,
        listType: metadata.ListType || null,
        timestamp: metadata.TimeStamp || null,
        label: metadata.Label || null,
        directory: metadata.Directory || null,
        channel: metadata.Channel || null,
        channelName: metadata.ChannelName || null,
        tgFileId: metadata.TgFileId || null,
        tgChatId: null,
        tgBotToken: null,
        isChunked: metadata.IsChunked || false
    };
};

// ==================== 通用方法 ====================

/**
 * 通用的put方法，根据key类型自动选择存储位置
 */
D1Database.prototype.put = function(key, value, options) {
    options = options || {};

    if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        var operation = JSON.parse(value);
        return this.putIndexOperation(operationId, operation);
    } else if (key.startsWith('manage@')) {
        // 所有 manage@ 前缀的键统一存入 settings 表
        var category = key.split('@')[1] || '';
        return this.putSetting(key, value, category);
    } else {
        return this.putFile(key, value, options);
    }
};

/**
 * 通用的get方法，根据key类型自动选择获取位置
 */
D1Database.prototype.get = function(key) {
    var self = this;

    if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        return this.getIndexOperation(operationId).then(function(operation) {
            return operation ? JSON.stringify(operation) : null;
        });
    } else if (key.startsWith('manage@')) {
        return this.getSetting(key);
    } else {
        return this.getFile(key).then(function(file) {
            return file ? file.value : null;
        });
    }
};

/**
 * 通用的getWithMetadata方法
 */
D1Database.prototype.getWithMetadata = function(key) {
    var self = this;

    if (key.startsWith('manage@')) {
        return this.getSetting(key).then(function(value) {
            return value ? { value: value, metadata: {} } : null;
        });
    } else {
        return this.getFileWithMetadata(key);
    }
};

/**
 * 通用的delete方法
 */
D1Database.prototype.delete = function(key) {
    if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        return this.deleteIndexOperation(operationId);
    } else if (key.startsWith('manage@')) {
        return this.deleteSetting(key);
    } else {
        return this.deleteFile(key);
    }
};

/**
 * 通用的list方法
 */
D1Database.prototype.list = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var self = this;

    if (prefix.startsWith('manage@index@operation_')) {
        return this.listIndexOperations(options).then(function(operations) {
            var keys = operations.map(function(op) {
                return {
                    name: 'manage@index@operation_' + op.id
                };
            });
            return { keys: keys };
        });
    } else if (prefix.startsWith('manage@')) {
        return this.listSettings(options);
    } else {
        return this.listFiles(options);
    }
};

// 导出构造函数
export { D1Database };
