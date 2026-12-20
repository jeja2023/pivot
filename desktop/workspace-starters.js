'use strict';

const fs = require('node:fs');
const path = require('node:path');

const starters = {
    empty: {},
    node: {
        'package.json': '{\n  "private": true,\n  "scripts": { "test": "node --test" }\n}\n',
        'index.js': 'exports.add = (a, b) => a + b;\n',
        'index.test.js': "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('./index');\ntest('整数加法', () => assert.equal(add(2, 3), 5));\n"
    },
    python: {
        'app.py': 'def add(a, b):\n    return a + b\n',
        'test_app.py': 'from app import add\n\n\ndef test_add():\n    assert add(2, 3) == 5\n'
    },
    go: {
        'go.mod': 'module example.local/app\n\ngo 1.19\n',
        'app.go': 'package app\n\nfunc Add(a, b int) int { return a + b }\n',
        'app_test.go': 'package app\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(2, 3) != 5 {\n\t\tt.Fatal("加法结果错误")\n\t}\n}\n'
    },
    rust: {
        'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[test]\nfn test_add() { assert_eq!(add(2, 3), 5); }\n'
    },
    cpp: {
        'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.16)\nproject(app LANGUAGES CXX)\nenable_testing()\nadd_executable(app_test test.cpp)\nadd_test(NAME add COMMAND app_test)\n',
        'app.hpp': '#pragma once\ninline int add(int a, int b) { return a + b; }\n',
        'test.cpp': '#include "app.hpp"\nint main() { return add(2, 3) == 5 ? 0 : 1; }\n'
    },
    java: {
        'build.gradle': "apply plugin: 'java'\nrepositories {\n    if (file('/usr/share/maven-repo').exists()) { maven { url uri('/usr/share/maven-repo') } }\n    mavenCentral()\n}\ndependencies { testImplementation 'junit:junit:4.13.2' }\n",
        'src/main/java/App.java': 'public class App {\n    public static int add(int a, int b) { return a + b; }\n}\n',
        'src/test/java/AppTest.java': 'import org.junit.Test;\nimport static org.junit.Assert.assertEquals;\npublic class AppTest {\n    @Test public void add() { assertEquals(5, App.add(2, 3)); }\n}\n'
    },
    dotnet: {
        // 打包器默认排除 .csproj，创建工程时恢复标准文件名。
        get 'App.csproj'() { return fs.readFileSync(path.join(__dirname, 'workspace-templates/App.csproj.txt'), 'utf8'); },
        'App.cs': 'public static class App { public static int Add(int a, int b) => a + b; }\n',
        'AppTest.cs': 'using Microsoft.VisualStudio.TestTools.UnitTesting;\n[TestClass] public class AppTest {\n    [TestMethod] public void Add() => Assert.AreEqual(5, App.Add(2, 3));\n}\n'
    }
};

starters.maven = {
    'pom.xml': `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>local.example</groupId>
  <artifactId>app</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.source>8</maven.compiler.source>
    <maven.compiler.target>8</maven.compiler.target>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope>
    </dependency>
  </dependencies>
</project>
`,
    'src/main/java/App.java': starters.java['src/main/java/App.java'],
    'src/test/java/AppTest.java': starters.java['src/test/java/AppTest.java']
};

function emptyDirectory(root) {
    if (path.parse(root).root === root || fs.readdirSync(root).length) throw new Error('请选择一个空的项目目录，已有内容不会被覆盖。');
    if (root.split(path.sep).some(part => /^(?:\.git|\.pivot-worktrees)$/i.test(part)) || path.relative(root, fs.realpathSync.native(root))) {
        throw new Error('请在 Git 元数据和受管工作树之外选择普通空目录。');
    }
}

async function initializeProject(root, template, confirm, git) {
    if (typeof template !== 'string' || !Object.hasOwn(starters, template)) throw new Error('请选择支持的工程模板。');
    emptyDirectory(root);
    const files = {
        'README.md': '# ' + path.basename(root).replace(/[\r\n]/g, ' ') + '\n',
        '.gitignore': 'node_modules/\n__pycache__/\n.pytest_cache/\n.venv/\ntarget/\nbuild/\n.gradle/\nbin/\nobj/\n.env\n',
        'AGENTS.md': '修改前先核对调用方和测试。提交前运行相关测试，说明变更和未验证项。\n',
        'docs/PIVOT_MEMORY.md': '# 项目决策\n\n记录决策、依据、影响范围和验证方式，不写入凭据或个人信息。\n',
        ...starters[template]
    };
    if (!await confirm('初始化 Git 工程', root + '\n模板 ' + template + '，将创建以下文件并在 main 分支建立首次本地提交。\n' + Object.keys(files).join('\n'))) return false;
    emptyDirectory(root);
    try {
        // 独占创建文件和目录。发生并发写入或 Git 失败时保留现场，不递归清理用户选择的目录。
        const dirs = new Set();
        for (const [name, content] of Object.entries(files)) {
            let dir = root;
            for (const part of name.split('/').slice(0, -1)) {
                dir = path.join(dir, part);
                if (!dirs.has(dir)) { fs.mkdirSync(dir); dirs.add(dir); }
                if (path.relative(dir, fs.realpathSync.native(dir))) throw new Error('工程目录已变化。');
            }
            fs.writeFileSync(path.join(root, name), content, { flag: 'wx' });
        }
        fs.mkdirSync(path.join(root, '.git'));
        await git(root, ['init', '--template=', '-q', '-b', 'main']);
        await git(root, ['add', '--', ...Object.keys(files)]);
        await git(root, ['-c', 'user.name=Pivot', '-c', 'user.email=pivot@localhost', 'commit', '--no-gpg-sign', '-q', '-m', '初始化项目', '--', ...Object.keys(files)]);
        return true;
    } catch (_) { throw new Error('初始化中断，已保留创建的文件，未变更原授权。请检查所选目录和 Git 环境。'); }
}

module.exports = { initializeProject };
