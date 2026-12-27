const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const unzipper = require('unzipper');
const { validateSkillManifest, verifySkillSignature } = require('./agent-skills');
const { normalizeRelativeEntryPath, isSymlinkExternalAttributes } = require('./agent-path-safety');
const { scanSkillPackageEntries } = require('./agent-skill-supply-chain');
const { parseSkillSourceMarkdown, isSkillSourceMarkdown } = require('./agent-skill-source');

const MAX_PACKAGE_BYTES = 100 * 1024 * 1024;
const MAX_PACKAGE_FILES = 128;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/**
 * 条目路径安全校验。
 * 落地方案 v1.2 §7.7 第 3 条：与本机交付写入共用同一套路径安全工具（agent-path-safety），
 * 不再各写一份，因此这里只做委派并保留原有的中文错误语义。
 */
function safeEntryPath(name) {
    try {
        return normalizeRelativeEntryPath(name);
    } catch (error) {
        const wrapped = new Error(`Skill 包包含非法或越权路径：${error.message}`);
        wrapped.code = 'AGENT_SKILL_PACKAGE_PATH_UNSAFE';
        throw wrapped;
    }
}

function packageDigest(entries) {
    // The detached signature must not sign itself. Keep the digest stable
    // while allowing SKILL.sig/package.sig to be added after signing.
    const ordered = [...entries]
        .filter(entry => !['SKILL.sig', 'package.sig'].includes(entry.name))
        .sort((a, b) => a.name.localeCompare(b.name));
    const hash = crypto.createHash('sha256');
    ordered.forEach(entry => hash.update(entry.name).update('\0').update(crypto.createHash('sha256').update(entry.data).digest('hex')).update('\0'));
    return hash.digest('hex');
}

function verifyPackageSignature(digest, signature, publicKey, algorithm = 'RSA-SHA256') {
    if (!signature || !publicKey) return { verified: false, reason: 'unsigned' };
    try {
        const verifier = crypto.createVerify(algorithm);
        verifier.update(String(digest));
        verifier.end();
        return { verified: verifier.verify(publicKey, Buffer.from(String(signature).trim(), 'base64')) };
    } catch (error) { return { verified: false, reason: error.message }; }
}

const MAX_SKILL_COMPRESSION_RATIO = 100;
const RATIO_CHECK_MIN_BYTES = 1024 * 1024;

async function readZipEntryStreamWithLimit(file, { maxBytes, compressedSize = 0, maxCompressionRatio = MAX_SKILL_COMPRESSION_RATIO } = {}) {
    const stream = file.stream();
    const chunks = [];
    let actualBytes = 0;
    try {
        for await (const chunk of stream) {
            const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            actualBytes += piece.length;
            if (actualBytes > maxBytes) {
                stream.destroy();
                const err = new Error('Skill 包实际解压大小超过限制。');
                err.status = 413;
                err.code = 'SKILL_PACKAGE_UNPACKED_TOO_LARGE';
                throw err;
            }
            if (compressedSize > 0 && actualBytes > RATIO_CHECK_MIN_BYTES && actualBytes / compressedSize > maxCompressionRatio) {
                stream.destroy();
                const err = new Error('Skill 包压缩比异常，已拒绝解压。');
                err.status = 413;
                err.code = 'SKILL_PACKAGE_COMPRESSION_RATIO';
                throw err;
            }
            chunks.push(piece);
        }
        return Buffer.concat(chunks, actualBytes);
    } catch (error) {
        try { stream.destroy(); } catch (_) {}
        throw error;
    }
}

async function readSkillPackage(zipPath, options = {}) {
    const stat = await fsp.stat(zipPath);
    const maxPackageBytes = Number(options.maxPackageBytes) || MAX_PACKAGE_BYTES;
    const maxUnpackedBytes = Number(options.maxUnpackedBytes) || MAX_UNPACKED_BYTES;
    const maxCompressionRatio = Number(options.maxCompressionRatio) || MAX_SKILL_COMPRESSION_RATIO;
    if (stat.size > maxPackageBytes) throw new Error('Skill 包超过大小限制。');
    const directory = await unzipper.Open.file(zipPath);
    const entries = [];
    const names = new Set();
    let totalBytes = 0;
    if (directory.files.length > (Number(options.maxFiles) || MAX_PACKAGE_FILES)) throw new Error('Skill 包文件数量超过限制。');
    for (const file of directory.files) {
        if (file.type === 'Directory') continue;
        const name = safeEntryPath(file.path);
        if (names.has(name)) throw new Error('Skill 包包含重复文件路径。');
        names.add(name);
        // 符号链接必须在解包前拒绝：写盘阶段再判断已经晚了。
        if (isSymlinkExternalAttributes(file.externalFileAttributes)) {
            throw new Error(`Skill 包禁止包含符号链接条目：${name}`);
        }
        const declaredSize = Number(file.uncompressedSize);
        if (Number.isFinite(declaredSize) && declaredSize >= 0 && totalBytes + declaredSize > maxUnpackedBytes) {
            throw new Error('Skill 包解压后超过大小限制。');
        }
        const compressedSize = Math.max(0, Number(file.compressedSize ?? file.vars?.compressedSize ?? 0) || 0);
        // 流式限流读取真实解压字节数，防止篡改 ZIP 中央目录头 uncompressedSize 触发 Zip Bomb OOM。
        const remainingBytes = Math.max(0, maxUnpackedBytes - totalBytes);
        const data = await readZipEntryStreamWithLimit(file, {
            maxBytes: remainingBytes,
            compressedSize,
            maxCompressionRatio
        });
        totalBytes += data.length;
        if (totalBytes > maxUnpackedBytes) throw new Error('Skill 包解压后超过大小限制。');
        entries.push({
            name,
            data,
            compressedSize,
            uncompressedSize: Number.isFinite(declaredSize) ? declaredSize : data.length,
            externalFileAttributes: Number(file.externalFileAttributes) || 0
        });
    }
    const manifests = entries.filter(entry => ['SKILL.yaml', 'SKILL.yml', 'SKILL.json', 'SKILL.md'].includes(entry.name));
    if (manifests.length > 1) throw new Error('Skill 包只能包含一个根目录清单文件。');
    const manifestEntry = manifests[0];
    if (!manifestEntry) throw new Error('Skill 包缺少根目录 SKILL.yaml。');
    const signatureEntry = entries.find(entry => entry.name === 'SKILL.sig' || entry.name === 'package.sig');
    const instructionEntries = entries.filter(entry => entry.name === 'INSTRUCTIONS.md' || entry.name === 'instructions.md');
    if (instructionEntries.length > 1) throw new Error('Skill 包包含冲突的指令文件。');
    const instructionEntry = instructionEntries[0];
    // 单文件配方必须保留正文；双来源仅在内容一致时接受，避免验签后执行另一份指令。
    const parsedSource = isSkillSourceMarkdown(manifestEntry.name)
        ? parseSkillSourceMarkdown(manifestEntry.data.toString('utf8')) : null;
    const separateInstructions = instructionEntry ? instructionEntry.data.toString('utf8') : '';
    if (parsedSource && separateInstructions.trim() && parsedSource.instructions.trim() !== separateInstructions.trim()) {
        throw new Error('SKILL.md 正文与独立指令文件不一致，请只保留一个权威指令来源。');
    }
    return {
        entries,
        manifestEntryName: manifestEntry.name,
        manifestText: manifestEntry.data.toString('utf8'),
        instructions: parsedSource ? parsedSource.instructions : separateInstructions,
        signature: signatureEntry ? signatureEntry.data.toString('utf8').trim() : '',
        signatureForm: signatureEntry ? 'detached' : 'embedded',
        digest: packageDigest(entries),
        bytes: totalBytes
    };
}

async function verifySkillPackage(zipPath, options = {}) {
    const pack = await readSkillPackage(zipPath, options);
    // SKILL.md 与 SKILL.yaml 走同一条规范化路径，保证清单事实来源唯一（§5.2 第 1/2 条）。
    const manifestValue = isSkillSourceMarkdown(pack.manifestEntryName)
        ? parseSkillSourceMarkdown(pack.manifestText).manifest
        : pack.manifestText;
    const checked = validateSkillManifest(manifestValue, options);
    if (!checked.valid) return { valid: false, errors: checked.errors, package: pack, manifest: checked };
    const manifestSignature = verifySkillSignature(checked.manifest, options);
    const packageSignature = verifyPackageSignature(pack.digest, pack.signature, options.publicKey, options.algorithm);
    const signatureRequired = options.requireSignature === true;
    const signatureValid = pack.signature ? packageSignature.verified : manifestSignature.verified;
    const supplyChain = scanSkillPackageEntries(pack.entries, checked.manifest);
    const errors = [];
    if (signatureRequired && !signatureValid) errors.push('Skill 包缺少有效数字签名。');
    if (signatureRequired && !pack.signature) errors.push('仅签署清单的旧技能包未覆盖正文，请使用覆盖完整包的分离签名重新签发。');
    if (checked.manifest.package_digest && String(checked.manifest.package_digest).replace(/^sha256:/i, '').toLowerCase() !== pack.digest) errors.push('Skill 包 package_digest 校验失败。');
    errors.push(...supplyChain.errors);
    return {
        valid: errors.length === 0,
        errors,
        package: pack,
        manifest: checked,
        manifestSignature,
        packageSignature,
        signatureValid,
        signatureForm: pack.signatureForm,
        supplyChain
    };
}

/**
 * 安装 Skill 包到内容寻址目录。
 * 落地方案 v1.2 §5.2 第 4 条与阶段 0.8：
 * 1. 目录名取内容摘要（sha256/<contentDigest>），同一逻辑版本摘要不同即产生新目录；
 * 2. 绝不再对由 manifest 推导出的路径执行 rm -rf；已存在的摘要目录视为同一制品直接复用，
 *    从而使安装目录不可变，也消除路径穿越删除目标外内容的风险。
 */
async function installSkillPackage(zipPath, options = {}) {
    const verified = await verifySkillPackage(zipPath, options);
    if (!verified.valid) {
        const error = new Error(`Skill 包校验失败：${verified.errors.join('；')}`);
        error.code = 'AGENT_SKILL_PACKAGE_INVALID';
        error.details = verified;
        throw error;
    }
    const root = path.resolve(options.installRoot || require('./agent-skill-storage').resolveSkillStorageRoot());
    const contentDigest = verified.package.digest;
    if (!/^[0-9a-f]{64}$/.test(contentDigest)) throw new Error('Skill 包内容摘要非法，拒绝安装。');
    const installDir = path.join(root, 'sha256', contentDigest);
    async function ensurePackageDirectory(directory) {
        const resolved = path.resolve(directory), parent = path.dirname(resolved);
        if (parent !== resolved) await ensurePackageDirectory(parent);
        if(parent!==resolved){try { await fsp.mkdir(resolved, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }}
        const stat = await fsp.lstat(resolved);
        const real = await fsp.realpath(resolved);
        const same = process.platform === 'win32' ? real.toLowerCase() === resolved.toLowerCase() : real === resolved;
        if (!stat.isDirectory() || stat.isSymbolicLink() || !same) throw new Error('Skill 包安装目录经过链接，已拒绝写入。');
    }
    await ensurePackageDirectory(installDir);
    for (const entry of verified.package.entries) {
        const target = path.join(installDir, entry.name);
        const relative = path.relative(installDir, target);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Skill 包安装路径越权。');
        await ensurePackageDirectory(path.dirname(target));
        // 不跟随已存在的文件或目录链接，重用前核对字节而不是仅凭路径存在。
        if (path.resolve(await fsp.realpath(path.dirname(target))) !== path.resolve(path.dirname(target))) throw new Error('Skill 包安装目录经过链接，已拒绝写入。');
        try { await fsp.writeFile(target, entry.data, { mode: 0o600, flag: 'wx' }); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const stat = await fsp.lstat(target);
            if (!stat.isFile() || stat.isSymbolicLink() || !(await fsp.readFile(target)).equals(entry.data)) throw new Error('已安装 Skill 包内容已变化，不能重用。');
        }
    }
    await require('./agent-skill-resources').readInstalledSkillResources(installDir, { root });

    return { ...verified, installDir, contentDigest };
}

module.exports = {
    MAX_PACKAGE_BYTES,
    MAX_PACKAGE_FILES,
    MAX_UNPACKED_BYTES,
    installSkillPackage,
    packageDigest,
    readSkillPackage,
    verifyPackageSignature,
    verifySkillPackage
};
