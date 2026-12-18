'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../client/chat/engine-streaming.js'), 'utf8');
const settingsShell = fs.readFileSync(path.join(__dirname, '../client/chat/partials/settings/shell-start.html'), 'utf8');
const monitorHtml = fs.readFileSync(path.join(__dirname, '../client/chat/partials/settings/monitor.html'), 'utf8');

test('普通用户通过对话纠正，不再渲染路由建议表单或提交内部动作 ID', () => {
    assert.doesNotMatch(source, /showRouteFeedbackForm|chat-route-feedback-form|提交路由建议|decision_feedback/);
    assert.doesNotMatch(source, /\/decision-feedback/);
    assert.match(source, /function renderAssistantRouteMetadata/);
});

test('系统监控仅提供概览与服务，旧反馈模块不再加载', () => {
    assert.doesNotMatch(settingsShell, /id="tab-(decision-review|route-feedback)"/);
    assert.deepEqual([...monitorHtml.matchAll(/data-quality-section="(.*?)"/g)].map(item => item[1]), ['overview', 'services']);
    assert.doesNotMatch(monitorHtml, /route-feedback|monitor-failure|对话诊断|monitor-chat-execution/);
    const admin = fs.readFileSync(path.join(__dirname, '../client/chat/admin.js'), 'utf8');
    assert.doesNotMatch(admin, /decision-feedback-review/);
});
