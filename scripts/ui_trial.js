/** 浏览器 UI 试跑（Playwright + Chromium，可选工具，不属于运行时依赖）。
 *
 * 覆盖：多张草稿逐张提交只更新本行、刷新后草稿仍在、两单交错返回、
 * 回执丢失后核对（原单仍有效已收分 / 仍待评 / 已作废）、两标签页同时交同一单、
 * 无 JS 服务端回退。
 *
 * 用法：
 *   npm install playwright && npx playwright install chromium
 *   BASE=http://127.0.0.1:8000 node scripts/ui_trial.js
 * 可加 PLAYWRIGHT_CHROMIUM_EXECUTABLE 指定 Chromium 可执行文件。
 */
const { chromium } = require('playwright');
const path = require('path');
const BASE = process.env.BASE || 'http://127.0.0.1:8000';
const SAMPLE = process.env.SAMPLE
  || path.resolve(__dirname, '..', 'data', 'sample_data.json');
const fs = require('fs');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: cond ? '' : (detail || '') });
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${!cond && detail ? ' -- ' + detail : ''}`);
}

async function reloadSample(request) {
  const sample = JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
  const r = await request.post(BASE + '/api/admin/load?replace=1', { data: sample });
  if (!r.ok()) throw new Error('reload failed: ' + r.status());
}

(async () => {
  const browser = await chromium.launch({
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  // ---------- 场景 1：先填多张单，再逐张提交，只更新本行 ----------
  await reloadSample(context.request);
  await page.goto(BASE + '/judges/J05');
  const rows = page.locator('tr[data-state="pending"]');
  const n = await rows.count();
  check('J05 派单页有至少 3 张待评单', n >= 3, `count=${n}`);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await rows.nth(i).getAttribute('data-assignment-id'));
  const inputs = [];
  for (let i = 0; i < 3; i++) inputs.push(rows.nth(i).locator('input[name=score]'));
  for (let i = 0; i < 3; i++) await inputs[i].fill(String(80 + i));

  // 草稿全部就位
  const drafts = await page.$$eval('tr[data-state="pending"] input[name=score]', els => els.map(e => e.value));
  check('三张单的草稿同时存在', drafts.slice(0, 3).join(',') === '80,81,82', drafts.join(','));

  // 提交第一张：只更新第一行
  await rows.nth(0).locator('button[type=submit]').click();
  await page.waitForFunction(id => {
    const row = document.querySelector(`tr[data-assignment-id="${id}"]`);
    return row && row.getAttribute('data-state') === 'scored';
  }, ids[0], { timeout: 10000 });
  const row0 = page.locator(`tr[data-assignment-id="${ids[0]}"]`);
  check('提交后第一行变为已收分', (await row0.getAttribute('data-state')) === 'scored');
  check('第一行显示库中分数 80', (await row0.locator('.row-score').textContent()).includes('80'));
  check('第一行不再有输入框', (await row0.locator('input[name=score]').count()) === 0);
  const remain = await page.$$eval('tr[data-state="pending"] input[name=score]', els => els.map(e => e.value));
  check('其他行草稿全部保留', remain.includes('81') && remain.includes('82'), remain.join(','));

  // 提交第二张
  const rowId1 = ids[1];
  await page.locator(`tr[data-assignment-id="${rowId1}"] button[type=submit]`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'scored', rowId1, { timeout: 10000 });
  check('第二行收分 81', (await page.locator(`tr[data-assignment-id="${ids[1]}"] .row-score`).textContent()).includes('81'));
  const remain2 = await page.$$eval('tr[data-state="pending"] input[name=score]', els => els.map(e => e.value));
  check('第三行草稿 82 仍在', remain2.includes('82'), remain2.join(','));

  // 刷新后草稿还在（sessionStorage）
  await page.reload();
  const afterReload = await page.$$eval('tr[data-state="pending"] input[name=score]', els => els.map(e => e.value));
  check('刷新后未提交的草稿仍在', afterReload.includes('82'), afterReload.join(','));

  // ---------- 场景 2：两单交错返回（人为延迟第一单回执） ----------
  await reloadSample(context.request);
  await page.goto(BASE + '/judges/J05');
  const pend2 = page.locator('tr[data-state="pending"]');
  const a1 = await pend2.nth(0).getAttribute('data-assignment-id');
  const a2 = await pend2.nth(1).getAttribute('data-assignment-id');
  await page.locator(`tr[data-assignment-id="${a1}"] input`).fill('90');
  await page.locator(`tr[data-assignment-id="${a2}"] input`).fill('91');

  // 第一单延迟 2500ms 返回，第二单立即返回
  let releaseFirst;
  const firstGate = new Promise(res => { releaseFirst = res; });
  let seenFirst = false;
  await page.route(BASE + `/assignments/${a1}/score`, async route => {
    seenFirst = true;
    await firstGate;
    await route.continue();
  });
  await page.locator(`tr[data-assignment-id="${a1}"] button[type=submit]`).click();
  await page.waitForFunction(id => {
    const b = document.querySelector(`tr[data-assignment-id="${id}"] button[type=submit]`);
    return b && b.textContent.includes('提交中');
  }, a1, { timeout: 5000 });
  check('第一单等待回执时按钮显示提交中', true);

  // 第一单未回时，第二单照常填写并提交成功
  const input2 = page.locator(`tr[data-assignment-id="${a2}"] input`);
  check('第一单等待中，第二单输入框仍可用', await input2.isEnabled());
  await input2.fill('92');
  await page.locator(`tr[data-assignment-id="${a2}"] button[type=submit]`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'scored', a2, { timeout: 8000 });
  check('第二单先返回并收分 92', (await page.locator(`tr[data-assignment-id="${a2}"] .row-score`).textContent()).includes('92'));
  check('此时第一单仍在等待（未误标成功）',
    (await page.locator(`tr[data-assignment-id="${a1}"]`).getAttribute('data-state')) === 'pending');

  releaseFirst();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'scored', a1, { timeout: 8000 });
  check('第一单随后返回并收分 90（交错完成）', (await page.locator(`tr[data-assignment-id="${a1}"] .row-score`).textContent()).includes('90'));
  await page.unroute(BASE + `/assignments/${a1}/score`);

  // ---------- 场景 3：回执丢失 —— 原单仍有效 ----------
  await reloadSample(context.request);
  await page.goto(BASE + '/judges/J05');
  const p3 = page.locator('tr[data-state="pending"]');
  const lost = await p3.nth(0).getAttribute('data-assignment-id');
  await page.locator(`tr[data-assignment-id="${lost}"] input`).fill('88');
  // 请求已到达服务器并入库，但回执被网络掐断（模拟：abort 掉响应）
  await page.route(BASE + `/assignments/${lost}/score`, async route => {
    await route.fetch();       // 真正提交，分数进库
    await route.abort('failed'); // 回执丢失
  });
  await page.locator(`tr[data-assignment-id="${lost}"] button[type=submit]`).click();
  await page.waitForFunction(id => {
    const row = document.querySelector(`tr[data-assignment-id="${id}"]`);
    return row && row.getAttribute('data-state') === 'unknown';
  }, lost, { timeout: 8000 });
  const r3 = page.locator(`tr[data-assignment-id="${lost}"]`);
  check('回执丢失后行状态为待核对', (await r3.getAttribute('data-state')) === 'unknown');
  check('回执丢失后输入仍保留 88', (await r3.locator('input').inputValue()) === '88');
  check('回执丢失后提交按钮停用', await r3.locator('button[type=submit]').isDisabled());
  check('提示引导点核对', (await r3.locator('.row-msg').textContent()).includes('核对'));
  await page.unroute(BASE + `/assignments/${lost}/score`);

  // 点核对：库中实际已收分，显示库里的分数
  await r3.locator('.js-check').click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'scored', lost, { timeout: 8000 });
  check('核对后显示库中分数 88', (await r3.locator('.row-score').textContent()).includes('88'));
  check('核对提示“库中分数”', (await r3.locator('.row-msg').textContent()).includes('库中'));
  check('核对后本行不可再提交', (await r3.locator('input[name=score]').count()) === 0);

  // 服务端状态确实入库
  const state1 = await (await context.request.get(BASE + `/assignments/${lost}/state`)).json();
  check('服务端记录该单已收分 88', state1.state === 'scored' && state1.score === 88, JSON.stringify(state1));

  // ---------- 场景 4：回执丢失 —— 原单仍待评（可重试） ----------
  await reloadSample(context.request);
  await page.goto(BASE + '/judges/J05');
  const p4 = page.locator('tr[data-state="pending"]');
  const lost2 = await p4.nth(0).getAttribute('data-assignment-id');
  await page.locator(`tr[data-assignment-id="${lost2}"] input`).fill('77');
  // 模拟请求根本没到服务器：直接断掉
  await page.route(BASE + `/assignments/${lost2}/score`, async route => {
    await route.abort('failed');
  });
  await page.locator(`tr[data-assignment-id="${lost2}"] button[type=submit]`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'unknown', lost2, { timeout: 8000 });
  await page.locator(`tr[data-assignment-id="${lost2}"] .js-check`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'pending', lost2, { timeout: 8000 });
  check('核对确认仍待评：输入保留 77', (await page.locator(`tr[data-assignment-id="${lost2}"] input`).inputValue()) === '77');
  await page.unroute(BASE + `/assignments/${lost2}/score`);
  const state2 = await (await context.request.get(BASE + `/assignments/${lost2}/state`)).json();
  check('服务端该单仍待评', state2.state === 'pending' && state2.score === null, JSON.stringify(state2));
  // 重试提交成功
  await page.locator(`tr[data-assignment-id="${lost2}"] button[type=submit]`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'scored', lost2, { timeout: 8000 });
  check('核对仍待评后重试成功', (await page.locator(`tr[data-assignment-id="${lost2}"] .row-score`).textContent()).includes('77'));

  // ---------- 场景 4b：回执丢失，核对发现原单已作废 ----------
  await reloadSample(context.request);
  await page.goto(BASE + '/judges/J05');
  const p4b = page.locator('tr[data-state="pending"]');
  const lost3 = await p4b.nth(0).getAttribute('data-assignment-id');
  const info3 = await (await context.request.get(BASE + `/assignments/${lost3}/state`)).json();
  await page.locator(`tr[data-assignment-id="${lost3}"] input`).fill('64');
  await page.route(BASE + `/assignments/${lost3}/score`, async route => {
    await route.fetch();   // 服务端会因已作废返回 409
    await route.abort('failed');  // 回执丢失
  });
  // 提交前，这张单被补报回避作废
  await context.request.post(BASE + '/api/recusals', { data: { judge_code: 'J05', work_code: info3.work_code } });
  await page.locator(`tr[data-assignment-id="${lost3}"] button[type=submit]`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'unknown', lost3, { timeout: 8000 });
  const r4b = page.locator(`tr[data-assignment-id="${lost3}"]`);
  check('回执丢失（原单已作废）时输入保留', (await r4b.locator('input').inputValue()) === '64');
  await page.unroute(BASE + `/assignments/${lost3}/score`);
  await r4b.locator('.js-check').click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'voided', lost3, { timeout: 8000 });
  check('核对发现原单已作废并停用提交', (await r4b.locator('input[name=score]').count()) === 0);
  const voidMsg = await r4b.locator('.row-msg').textContent();
  check('核对提示原单已作废且改派新单另填', voidMsg.includes('已作废') && voidMsg.includes('另有') || voidMsg.includes('改派'), voidMsg);
  const s3 = await (await context.request.get(BASE + `/assignments/${lost3}/state`)).json();
  check('服务端该单确实已作废且无分数', s3.state === 'voided' && s3.score === null, JSON.stringify(s3));

  // ---------- 场景 5：原单已作废（改派后） ----------
  await reloadSample(context.request);
  // 通过 API 让 J01->W07 作废旧单，并完成改派
  await context.request.post(BASE + '/api/recusals', { data: { judge_code: 'J01', work_code: 'W07' } });
  const pv = await (await context.request.post(BASE + '/api/previews')).json();
  // 确认改派
  const conf = await context.request.post(BASE + `/api/previews/${pv.token}/confirm`);
  check('改派确认成功（准备作废旧单）', conf.ok(), String(conf.status()));
  const oldId = pv.plan.remove[0].assignment_id;
  const oldJudge = pv.plan.remove[0].judge_code;
  const oldWork = pv.plan.remove[0].work_code;

  await page.goto(BASE + '/' + `judges/${oldJudge}`);
  await page.reload();
  const oldRow = page.locator(`tr[data-assignment-id="${oldId}"]`);
  check(`旧单 #${oldId} 显示已作废`, (await oldRow.getAttribute('data-state')) === 'voided');
  check('旧单行无输入框', (await oldRow.locator('input').count()) === 0);
  check('旧单行提示已作废', (await oldRow.textContent()).includes('已作废'));
  // 刷新后出现改派的新单（新的一行）
  const newIds = await page.$$eval('tr[data-state="pending"]', els => els.map(e => e.getAttribute('data-assignment-id')));
  check('改派新单作为新的一行出现', newIds.length > 0, newIds.join(','));

  // 如果旧单在改派前就被别处作废，而页面上还显示可提交：提交 -> 原行提示并停用
  // 用另一张单：J05->W06 由 API 补报回避作废，再在页面提交
  await reloadSample(context.request);
  await page.goto(BASE + '/judges/J05');
  const vId = await page.locator('tr[data-state="pending"]').nth(0).getAttribute('data-assignment-id');
  const vInfo = await (await context.request.get(BASE + `/assignments/${vId}/state`)).json();
  await context.request.post(BASE + '/api/recusals', { data: { judge_code: 'J05', work_code: vInfo.work_code } });
  await page.locator(`tr[data-assignment-id="${vId}"] input`).fill('66');
  await page.locator(`tr[data-assignment-id="${vId}"] button[type=submit]`).click();
  await page.waitForFunction(id => document.querySelector(`tr[data-assignment-id="${id}"]`).getAttribute('data-state') === 'voided', vId, { timeout: 8000 });
  check('提交到已作废旧单：原行变为已作废', true);
  check('原行提示停用提交', (await page.locator(`tr[data-assignment-id="${vId}"] .row-msg`).textContent()).includes('停用'));
  check('原行输入框已移除', (await page.locator(`tr[data-assignment-id="${vId}"] input[name=score]`).count()) === 0);

  // ---------- 场景 6：两个标签页同时交同一单 ----------
  await reloadSample(context.request);
  const page2 = await context.newPage();
  await page.goto(BASE + '/judges/J04');
  await page2.goto(BASE + '/judges/J04');
  const sharedRow = page.locator('tr[data-state="pending"]').first();
  const sharedId = await sharedRow.getAttribute('data-assignment-id');
  await page.locator(`tr[data-assignment-id="${sharedId}"] input`).fill('60');
  await page2.locator(`tr[data-assignment-id="${sharedId}"] input`).fill('61');
  // 两个标签页几乎同时点提交
  await Promise.all([
    page.locator(`tr[data-assignment-id="${sharedId}"] button[type=submit]`).click(),
    page2.locator(`tr[data-assignment-id="${sharedId}"] button[type=submit]`).click(),
  ]);
  await page.waitForTimeout(1200);
  const st = await (await context.request.get(BASE + `/assignments/${sharedId}/state`)).json();
  check('两个标签页同时交同一单：库中只有一个分数', st.state === 'scored' && (st.score === 60 || st.score === 61), JSON.stringify(st));
  const t1 = await page.locator(`tr[data-assignment-id="${sharedId}"]`).getAttribute('data-state');
  const t2 = await page2.locator(`tr[data-assignment-id="${sharedId}"]`).getAttribute('data-state');
  check('两个标签页都显示已收分（先入库者）', t1 === 'scored' && t2 === 'scored', `${t1}/${t2}`);
  const s1 = await page.locator(`tr[data-assignment-id="${sharedId}"] .row-score`).textContent();
  const s2 = await page2.locator(`tr[data-assignment-id="${sharedId}"] .row-score`).textContent();
  check('两页显示的分数与库中一致', s1.includes(String(st.score)) && s2.includes(String(st.score)), `${s1} | ${s2}`);
  await page2.close();

  // ---------- 场景 7：无 JS 回退（服务端整页） ----------
  await reloadSample(context.request);
  const noJs = await browser.newContext({ javaScriptEnabled: false });
  const p7 = await noJs.newPage();
  await p7.goto(BASE + '/judges/J05');
  const idA = await p7.locator('tr[data-state="pending"]').nth(0).getAttribute('data-assignment-id');
  const idB = await p7.locator('tr[data-state="pending"]').nth(1).getAttribute('data-assignment-id');
  await p7.locator(`tr[data-assignment-id="${idA}"] input`).fill('70');
  await p7.locator(`tr[data-assignment-id="${idB}"] input`).fill('71');
  await p7.locator(`tr[data-assignment-id="${idA}"] button[type=submit]`).click();
  await p7.waitForLoadState();
  check('无 JS 提交后回到同一派单页', p7.url().includes('/judges/J05'));
  check('无 JS 后该行显示已收分', (await p7.locator(`tr[data-assignment-id="${idA}"]`).getAttribute('data-state')) === 'scored');
  check('无 JS 后另一行草稿未保留（服务端回退，说明仅 JS 增强）',
    (await p7.locator(`tr[data-assignment-id="${idB}"] input`).inputValue()) === '');
  // 无 JS 的核对按钮不工作，但服务端状态接口可用
  await noJs.close();

  check('页面无 JS 运行时错误', errors.length === 0, errors.join(' | '));
  await browser.close();

  const failed = results.filter(r => !r.ok);
  console.log(`\n== ${results.length} 项 UI 检查，${failed.length} 项失败 ==`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
