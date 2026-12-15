'use strict';
/* global navigator, window -- 浏览器测试回调在页面上下文运行。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright');

test('首次访问和退出后只检查登录状态，存在续期凭证时仍能自动登录', async t => {
    const auth = require('../server/auth');
    const { execute } = require('../server/db/client');
    const username = 'renew_' + Date.now();
    const password = 'Pivot-Test-123!';
    const user = await auth.register(username, password, '自动登录测试', 'QA');
    t.after(async () => {
        await execute('DELETE FROM refresh_tokens WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    });
    const app = express(), requests = [];
    const pass = (_req, _res, next) => next();
    app.get('/', (_req, res) => res.type('html').send(`<!doctype html>
        <script>window.Pivot={legacy:{showAuth(){window.view='login'},showApp(){window.view='app'}}}</script>
        <script src="/auth-session-coordinator.js"></script><script src="/config.js"></script>
        <script>window.checked = checkLogin().then(() => window.view)</script>`));
    for (const script of ['auth-session-coordinator.js', 'config.js']) {
        app.get('/' + script, (_req, res) => res.sendFile(path.resolve('client/chat', script)));
    }
    app.use(express.json(), (req, _res, next) => {
        if (req.path.startsWith('/api/auth/')) requests.push(req.path);
        next();
    });
    app.use('/api', auth.csrfMiddleware, require('../server/routes/auth').createAuthRouter({
        authMiddleware: auth.authMiddleware, loginLimiter: pass, isPublicRegistrationEnabled: () => false, logAction() {}
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const open = async () => {
        requests.length = 0;
        await page.goto(origin);
        return page.evaluate(() => window.checked);
    };
    assert.equal(await open(), 'login');
    assert.deepEqual(requests, ['/api/auth/me']);
    const anonymous = await page.request.get(origin + '/api/auth/me');
    assert.match(anonymous.headers()['cache-control'], /no-store/);
    assert.deepEqual(await anonymous.json(), { authenticated: false, code: 'AUTH_MISSING', hasRefreshToken: false });
    const login = await page.request.post(origin + '/api/auth/login', { data: { username, password } });
    assert.equal(login.status(), 200);
    assert.equal((await (await page.request.get(origin + '/api/auth/me')).json()).hasRefreshToken, true);
    await page.context().clearCookies({ name: auth.AUTH_COOKIE_NAME });
    assert.deepEqual(await (await page.request.get(origin + '/api/auth/me')).json(),
        { authenticated: false, code: 'AUTH_MISSING', hasRefreshToken: true });
    assert.equal(await open(), 'app');
    assert.equal(requests.filter(url => url === '/api/auth/refresh').length, 1);
    assert.equal(await open(), 'app');
    assert.deepEqual(requests, ['/api/auth/me']);
    await page.evaluate(async () => {
        window.Pivot.api.beginLogout();
        await window.Pivot.api.fetch('/api/auth/logout', { method: 'POST' });
    });
    assert.equal(await open(), 'login');
    assert.deepEqual(requests, ['/api/auth/me']);
    const rejected = await page.request.post(origin + '/api/auth/refresh');
    assert.equal(rejected.status(), 401);
    assert.equal((await rejected.json()).code, 'REFRESH_TOKEN_MISSING');
});

test('多标签页共享刷新与 CSRF 状态，HTTP 的 IndexedDB 回退同样只轮换一次', async () => {
    const app=express();let refreshes=0;
    app.get('/',(_req,res)=>res.type('html').send('<!doctype html><script>window.Pivot={legacy:{}};</script><script src="/coordinator.js"></script><script src="/config.js"></script>'));
    app.get('/coordinator.js',(_req,res)=>res.sendFile(path.resolve('client/chat/auth-session-coordinator.js')));
    app.get('/config.js',(_req,res)=>res.sendFile(path.resolve('client/chat/config.js')));
    app.get('/api/auth/me',(req,res)=>res.json({authenticated:req.headers.cookie?.includes('audit_access=fresh')===true,csrfToken:'x'.repeat(32)}));
    app.post('/api/auth/refresh',async(req,res)=>{
        refreshes++;await new Promise(resolve=>setTimeout(resolve,50));
        if(refreshes>1)return res.status(401).json({error:'重复轮换'});
        res.cookie('audit_access','fresh');res.cookie('pivot_csrf_token','x'.repeat(32));res.json({csrfToken:'x'.repeat(32)});
    });
    const server=await new Promise(resolve=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});
    const browser=await chromium.launch({headless:true});
    try{
        for(const fallback of [false,true]){
            refreshes=0;const context=await browser.newContext();
            if(fallback)await context.addInitScript(()=>Object.defineProperty(navigator,'locks',{value:undefined}));
            const pages=await Promise.all([context.newPage(),context.newPage()]);
            await Promise.all(pages.map(page=>page.goto(`http://127.0.0.1:${server.address().port}`)));
            await Promise.all(pages.map(page=>page.evaluate(()=>window.Pivot.api.refreshAccessToken())));
            assert.equal(refreshes,1);
            for(const page of pages)assert.equal(await page.evaluate(()=>window.Pivot.api.authHeaders()['X-CSRF-Token']),'x'.repeat(32));
            await context.close();
        }
    }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
});

test('附件读取后切换账号必须重新鉴权，浏览器不得复用受控正文', async () => {
    const {queryOne,execute}=require('../server/db/client');
    const crypto=require('node:crypto'),session=crypto.randomUUID();
    const user=await queryOne("INSERT INTO users(username,password_hash,role) VALUES (?,'fixture','user') RETURNING id",['cache_'+session]);
    const file=path.join(process.env.PIVOT_UPLOAD_DIR,String(user.id),session,'file.txt');
    await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'受控附件正文');
    await execute('INSERT INTO sessions(id,user_id,title) VALUES (?,?,?)',[session,user.id,'缓存测试']);
    await execute('INSERT INTO attachments(user_id,session_id,file_path,file_name) VALUES (?,?,?,?)',[user.id,session,`uploads/${user.id}/${session}/file.txt`,'file.txt']);
    const app=express(),pass=(_req,_res,next)=>next();let checks=0;
    app.get('/',(_req,res)=>res.type('html').send('<!doctype html>缓存测试'));
    app.use(require('../server/routes/attachments').createAttachmentsRouter({authMiddleware(req,res,next){checks++;if(req.headers.cookie==='identity=A'){req.user={id:user.id};next();}else res.status(403).end();},uploadLimiter:pass,upload:{single:()=>pass},normalizePage:x=>x,normalizeLimit:x=>x,logAction(){}}));
    const server=await new Promise(resolve=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});
    const browser=await chromium.launch({headless:true});
    try{
        const context=await browser.newContext(),page=await context.newPage(),url=`http://127.0.0.1:${server.address().port}`;
        await context.addCookies([{name:'identity',value:'A',url}]);await page.goto(url);
        const target=`/uploads/${user.id}/${session}/file.txt`;
        assert.equal(await page.evaluate(async target=>(await fetch(target)).status,target),200);
        await context.addCookies([{name:'identity',value:'B',url}]);
        assert.equal(await page.evaluate(async target=>(await fetch(target)).status,target),403);
        assert.equal(checks,2);
    }finally{
        await browser.close();await new Promise(resolve=>server.close(resolve));
        await execute('DELETE FROM attachments WHERE session_id=?',[session]);await execute('DELETE FROM sessions WHERE id=?',[session]);await execute('DELETE FROM users WHERE id=?',[user.id]);
        await fs.unlink(file);
    }
});
