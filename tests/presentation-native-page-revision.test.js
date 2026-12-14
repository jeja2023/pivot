'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pageRevision } = require('../server/services/presentations/native/page-revision');
const documents = require('../server/services/presentations/native/documents');

test('原稿改写仅生成当前版本指定页的文字补丁', async () => {
    const object = (id, text) => ({ id, runs: [{ paragraph: 0, run: 0, text }] });
    const owner = { id: 1 };
    const lookup = async (user, id, version) => {
        assert.deepEqual([user, id, version], [owner, 'draft', 2]);
        return { current_version: 2, manifest_json: { slides: [
            { objects: [object('1', '保留文字')] }, { objects: [object('2', '原支出10万元')] }
        ] } };
    };
    const request = { baseVersion: 2, slideIndex: 1, instruction: '改成实际支出12万元。' };
    const { messages, parse } = await pageRevision(owner, 'draft', request, lookup);
    assert.doesNotMatch(messages[1].content, /保留文字/);
    const edit = (objectId, text) => ({ objectId, paragraph: 0, run: 0, text });
    const parseEdits = edits => parse(JSON.stringify({ edits }));
    assert.deepEqual(parseEdits([edit('2', '实际支出12万元')]), { patches: [
        { slideIndex: 1, objectId: '2', runs: [{ paragraph: 0, run: 0, text: '实际支出12万元' }] }
    ] });
    assert.throws(() => parseEdits([edit('1', '越页修改')]), /当前页以外/);
    assert.throws(() => parseEdits([edit('2', '支出90万元')]), /缺少依据/);
    await assert.rejects(pageRevision(owner, 'draft', request, async () => ({ current_version: 3 })), { code: 'PRESENTATION_NATIVE_CONFLICT' });
});

test('原稿协作者权限校验按角色限制编辑与评论，publicDocument 透出所有权与协作角色', async () => {
    const request = { baseVersion: 1, slideIndex: 0, instruction: '润色标题表述。' };
    const viewerRow = { owner_user_id: 1, current_version: 1, is_owner: false, collaborator_role: 'viewer', manifest_json: { slides: [{ objects: [] }] } };
    const commenterRow = { owner_user_id: 1, current_version: 1, is_owner: false, collaborator_role: 'commenter', manifest_json: { slides: [{ objects: [] }] } };
    const editorRow = { owner_user_id: 1, current_version: 1, is_owner: false, collaborator_role: 'editor', manifest_json: { slides: [{ objects: [{ id: '1', runs: [{ paragraph: 0, run: 0, text: '原标题' }] }] }] } };

    await assert.rejects(pageRevision({ id: 2 }, 'draft', request, async () => viewerRow), { code: 'PRESENTATION_EDIT_FORBIDDEN' });
    await assert.rejects(pageRevision({ id: 2 }, 'draft', request, async () => commenterRow), { code: 'PRESENTATION_EDIT_FORBIDDEN' });
    const editorRev = await pageRevision({ id: 2 }, 'draft', request, async () => editorRow);
    assert.equal(editorRev.messages.length, 2);

    assert.throws(() => documents.assertEditor({ id: 2, role: 'admin' }, viewerRow), { code: 'PRESENTATION_EDIT_FORBIDDEN' });
    assert.throws(() => documents.assertEditor({ id: 2 }, viewerRow), { code: 'PRESENTATION_EDIT_FORBIDDEN' });
    assert.throws(() => documents.assertEditor({ id: 2 }, commenterRow), { code: 'PRESENTATION_EDIT_FORBIDDEN' });
    assert.doesNotThrow(() => documents.assertEditor({ id: 2 }, editorRow));
    assert.throws(() => documents.assertCommenter({ id: 2 }, viewerRow), { code: 'PRESENTATION_COMMENT_FORBIDDEN' });
    assert.doesNotThrow(() => documents.assertCommenter({ id: 2 }, commenterRow));

    const pub = documents.publicDocument({
        id: 'native_test', title: '协作原稿', version: 2, current_version: 2, is_owner: false, collaborator_role: 'commenter',
        created_at: '2026-12-03', updated_at: '2026-12-03', manifest_json: { slides: [{ index: 0, previewRef: 'cas:1', objects: [] }] }
    });
    assert.equal(pub.isOwner, false);
    assert.equal(pub.collaboratorRole, 'commenter');
    assert.equal(pub.manifest.slides[0].previewRef, undefined);
    assert.match(pub.manifest.slides[0].previewUrl, /\/native\/documents\/native_test\/versions\/2\/preview\/0$/u);
});
