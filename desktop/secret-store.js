'use strict';

/**
 * 桌面端本地密钥安全存储：
 * 优先使用 Electron safeStorage（Windows DPAPI / macOS Keychain / Linux Secret Service）加密落盘，
 * 自动平滑迁移历史明文 desktop-secrets.json 并在确认落盘后删除明文文件。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./atomic-json');

const ENCRYPTED_SECRETS_FILENAME = 'desktop-secrets.bin';
const LEGACY_SECRETS_FILENAME = 'desktop-secrets.json';
const REQUIRED_SECRET_FIELDS = Object.freeze(['jwtSecret', 'dataEncryptionKey', 'stealthSecret']);

function defaultGenerateSecret() {
    return crypto.randomBytes(48).toString('hex');
}

function canUseSafeStorage(safeStorage) {
    try {
        return Boolean(
            safeStorage
            && typeof safeStorage.isEncryptionAvailable === 'function'
            && safeStorage.isEncryptionAvailable()
            && typeof safeStorage.encryptString === 'function'
            && typeof safeStorage.decryptString === 'function'
        );
    } catch (_) {
        return false;
    }
}

function readLegacyJson(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
        return null;
    }
}

function writeBufferAtomic(filePath, buffer) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, buffer, { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
}

function removeFileQuietly(filePath) {
    try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) {}
}

function readDesktopSecrets(userData, safeStorage) {
    const encryptedPath = path.join(userData, ENCRYPTED_SECRETS_FILENAME);
    const legacyPath = path.join(userData, LEGACY_SECRETS_FILENAME);
    if (canUseSafeStorage(safeStorage) && fs.existsSync(encryptedPath)) {
        try {
            const raw = fs.readFileSync(encryptedPath);
            const decrypted = safeStorage.decryptString(raw);
            const parsed = JSON.parse(decrypted);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch (_) {
            // 密文文件损坏或密钥环切换时回退检查历史明文文件或重新初始化。
        }
    }
    return readLegacyJson(legacyPath) || {};
}

function loadDesktopSecrets(userData, safeStorage, { generateSecret = defaultGenerateSecret, logger = console } = {}) {
    const encryptedPath = path.join(userData, ENCRYPTED_SECRETS_FILENAME);
    const legacyPath = path.join(userData, LEGACY_SECRETS_FILENAME);
    const encryptedAvailable = canUseSafeStorage(safeStorage);
    const hasEncryptedFile = fs.existsSync(encryptedPath);
    const hasLegacyFile = fs.existsSync(legacyPath);

    let secrets = {};
    let loadedFromEncrypted = false;
    if (encryptedAvailable && hasEncryptedFile) {
        try {
            const decrypted = safeStorage.decryptString(fs.readFileSync(encryptedPath));
            const parsed = JSON.parse(decrypted);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                secrets = parsed;
                loadedFromEncrypted = true;
            }
        } catch (_) {
            secrets = {};
        }
    }
    if (!loadedFromEncrypted && hasLegacyFile) {
        secrets = readLegacyJson(legacyPath) || {};
    }

    let changed = false;
    for (const field of REQUIRED_SECRET_FIELDS) {
        if (!secrets[field] || typeof secrets[field] !== 'string') {
            secrets[field] = generateSecret();
            changed = true;
        }
    }

    if (encryptedAvailable) {
        if (changed || !loadedFromEncrypted || hasLegacyFile) {
            const ciphertext = safeStorage.encryptString(JSON.stringify(secrets));
            writeBufferAtomic(encryptedPath, ciphertext);
            if (hasLegacyFile) {
                removeFileQuietly(legacyPath);
            }
        }
    } else if (changed || !hasLegacyFile) {
        logger?.warn?.('系统安全存储不可用，本地桌面密钥暂回退至受限权限文件存储。');
        writeJsonAtomic(legacyPath, secrets);
    }

    return secrets;
}

module.exports = {
    loadDesktopSecrets,
    readDesktopSecrets
};
