'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('长对话目录只解析变化的回复，按需扩展，切换会话不复用旧按钮', () => {
    let created = 0, parsed = 0, api;
    const records = Array.from({ length: 600 }, (_, n) => ({
        id: n + 1, role: n % 2 ? 'assistant' : 'user', content: '标题' + n
    }));
    const list = {
        children: [],
        replaceChildren() { this.children = []; },
        insertBefore(node, anchor) {
            this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, node);
        }
    };
    const document = {
        readyState: 'loading',
        addEventListener() {},
        getElementById(id) { return id === 'chat-outline-list' ? list : { hidden: false }; },
        createElement() {
            created++;
            return {
                append() {}, appendChild() {}, focus() {},
                addEventListener(event, listener) { this[event] = listener; },
                remove() { list.children.splice(list.children.indexOf(this), 1); }
            };
        }
    };
    const legacy = { currentUser: { id: 1 }, currentSessionId: 'a' };
    const virtual = { isActive: () => true, getRecords: () => records };
    const Pivot = { legacy, moduleApi: name => name === 'chat.messageVirtualizer' ? virtual : null,
        exposeModule(name, value) { api = value; } };
    vm.runInNewContext(fs.readFileSync(require.resolve('../client/chat/chat-ux-advanced'), 'utf8'), {
        document, window: { Pivot }, marked: { lexer(text) { parsed++; return [{ type: 'heading', text }]; } }
    });
    api.renderOutlineList();
    assert.equal(list.children.length, 101);
    assert.equal(parsed, 300);
    const first = list.children[0], second = list.children[1], initial = created;
    api.renderOutlineList();
    assert.equal(created, initial);
    assert.equal(parsed, 300);
    records[1].content = '已修改';
    api.renderOutlineList();
    assert.equal(parsed, 301);
    assert.equal(list.children[0], first);
    assert.notEqual(list.children[1], second);
    list.children.at(-1).click();
    assert.equal(list.children.length, 201);
    legacy.currentSessionId = 'b';
    api.renderOutlineList();
    assert.notEqual(list.children[0], first);
    assert.equal(list.children.length, 101);
});
