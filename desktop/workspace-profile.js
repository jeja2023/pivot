'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { CHECK_SCRIPTS } = require('../server/services/workspace-check-commands');

const descriptors = [
    ['pom.xml', 'Java', 'Maven', 'maven_test'],
    ['build.gradle', 'Java', 'Gradle', 'gradle_test'],
    ['build.gradle.kts', 'Java', 'Gradle', 'gradle_test'],
    ['go.mod', 'Go', 'Go Modules', 'go_test'],
    ['Cargo.toml', 'Rust', 'Cargo', 'cargo_test'],
    ['CMakeLists.txt', 'C/C++', 'CMake', 'cmake_test'],
    ['requirements.txt', 'Python', 'pip', 'python_pytest'],
    ['pyproject.toml', 'Python', 'pyproject', 'python_pytest'],
    ['tsconfig.json', 'TypeScript', 'TypeScript', ''],
    ['package.json', 'JavaScript', 'npm', '']
];

function collectBuildDependencies(file, text, names) {
    let pattern;
    if (file === 'go.mod') pattern = /^\s*(?:require\s+)?([\w./-]{1,140})\s+v\d/gm;
    else if (file === 'pom.xml') pattern = /<dependency>\s*(?:<groupId>[\w.-]+<\/groupId>\s*)?<artifactId>([\w.-]{1,140})<\/artifactId>/g;
    else if (file.startsWith('build.gradle')) pattern = /(?:implementation|api|testImplementation|runtimeOnly)\s*\(?['"]([\w.-]+:[\w.-]+):/g;
    else if (file.endsWith('.csproj')) pattern = /<PackageReference\s+Include="([\w.-]{1,140})"/g;
    else if (file === 'Cargo.toml') {
        let dependencies = false;
        for (const row of text.split(/\r?\n/)) {
            if (names.length >= 40) break;
            if (row.trim().startsWith('[')) dependencies = /^\s*\[(?:(?:dev|build)-)?dependencies\]/.test(row);
            const name = dependencies && /^\s*([\w-]{1,140})\s*=/.exec(row)?.[1];
            if (name) names.push(name);
        }
    }
    if (pattern) for (const match of text.matchAll(pattern)) {
        if (names.length >= 40) break;
        if (match[1].length <= 140) names.push(match[1]);
    }
}

// 仅读取根目录下的普通清单。只提取有限的包名，源地址、脚本正文和环境配置不进入项目摘要。
function manifest(root, name) {
    try {
        const file = path.join(root, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, fs.realpathSync.native(file))) return null;
        if (stat.size > 512 * 1024) return '';
        const data = fs.readFileSync(file);
        return isUtf8(data) && !data.includes(0) ? data.toString('utf8') : '';
    } catch (_) { return null; }
}

function workspaceProfile(root, grant = {}) {
    const languages = new Set(), buildTools = new Set(), frameworks = new Set(), tests = new Set();
    const manifests = [], scripts = [];
    const entries = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
    const files = new Set(entries);
    const dependencies = [];
    const dotnet = entries.find(name => /\.(?:slnx?|csproj)$/i.test(name));
    const candidates = dotnet ? [...descriptors, [dotnet, 'C#', '.NET', 'dotnet_test']] : descriptors;
    for (const [file, language, tool, test] of candidates) {
        if (!files.has(file)) continue;
        const text = manifest(root, file);
        if (text === null) continue;
        manifests.push(file);
        collectBuildDependencies(file, text, dependencies);
        languages.add(language);
        buildTools.add(tool);
        if (test) tests.add(test);
        if (file === 'package.json') {
            let pkg;
            try { pkg = JSON.parse(text); } catch (_) { continue; }
            for (const name of Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies })) {
                if (dependencies.length >= 40) break;
                if (/^(?:@[a-z0-9_-]+\/)?[a-z0-9._-]{1,100}$/i.test(name) && name.length <= 140) dependencies.push(name);
            }
            for (const name of ['react', 'vue', 'express', 'next', 'vite', 'fastify', '@angular/core', '@playwright/test']) {
                if (pkg?.dependencies?.[name] || pkg?.devDependencies?.[name]) frameworks.add(name);
            }
            for (const script of ['test', ...CHECK_SCRIPTS]) if (typeof pkg?.scripts?.[script] === 'string') scripts.push(script);
            tests.add(scripts.includes('test') ? 'npm_test' : 'node_test');
            if (frameworks.has('@playwright/test')) tests.add('playwright_test');
        }
        if (language === 'Java' && /spring-boot|org\.springframework\.boot/.test(text)) frameworks.add('Spring Boot');
        if (file === 'requirements.txt') {
            for (const row of text.split(/\r?\n/)) {
                const pkg = /^([a-z0-9._-]{1,120})(?:\[|[<>~=! ]|$)/i.exec(row)?.[1];
                if (pkg && !pkg.startsWith('-') && dependencies.length < 40) dependencies.push(pkg);
            }
        }
        if (language === 'Python') for (const name of ['django', 'flask', 'fastapi', 'pytest']) {
            if (new RegExp('\\b' + name + '\\b', 'i').test(text)) frameworks.add(name);
        }
    }
    for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'go.sum', 'Cargo.lock', 'poetry.lock']) {
        if (files.has(name)) manifests.push(name);
    }
    if (files.has('pnpm-lock.yaml')) buildTools.add('pnpm');
    if (files.has('yarn.lock')) buildTools.add('Yarn');
    if (entries.some(file => file.endsWith('.py'))) { languages.add('Python'); tests.add('python_pytest'); }
    if (entries.some(file => /\.[cm]?js$/.test(file)) && !files.has('package.json')) { languages.add('JavaScript'); tests.add('node_test'); }
    for (const name of ['gin-gonic/gin', 'gofiber/fiber', 'actix-web', 'axum', 'tokio', 'Microsoft.AspNetCore.App']) {
        if (dependencies.some(pkg => pkg === name || pkg.endsWith('/' + name))) frameworks.add(name);
    }
    const suggestedTests = [...tests];
    // npm 项目也能直接运行 Node 测试，浏览器测试可以使用镜像预装的 Playwright。
    const supported = new Set(tests);
    if (files.has('package.json')) supported.add('node_test');
    if (languages.has('TypeScript') || languages.has('JavaScript') || entries.some(file => file.endsWith('.html'))) {
        supported.add('playwright_test');
    }
    const requiredTest = grant.requiredTest || '';
    const requiredTestSupported = !requiredTest || !supported.size || supported.has(requiredTest);
    return { languages: [...languages], frameworks: [...frameworks], buildTools: [...buildTools], manifests, scripts, dependencies,
        suggestedTests, supportedTests: [...supported], requiredTest, requiredTestSupported,
        readiness: !requiredTestSupported ? '必测命令与项目清单不匹配' : !supported.size ? '尚未识别测试入口'
            : requiredTest ? '必测命令与项目清单匹配' : '未指定必测命令',
        environment: grant.image ? '项目专用镜像' : '设备默认镜像' };
}

module.exports = { workspaceProfile };
