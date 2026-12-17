// 多玩家模擬驗證：3 真人模擬 + 電腦補位，完整打 2 局
// 用法：PORT=3211 node server.js & BASE=http://localhost:3211 node test.mjs
const BASE = process.env.BASE || 'http://localhost:3211';
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log('✓', name); } else { fail++; console.log('✗ FAIL', name); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(path, body) {
  const r = await fetch(BASE + path, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j;
}
class Player {
  constructor(name) { this.name = name; }
  async create() { const j = await api('/api/create', { name: this.name });
    this.code = j.code; this.token = j.token; this.state = j.state; return j; }
  async join(code) { const j = await api('/api/join', { code, name: this.name });
    this.code = j.code; this.token = j.token; this.state = j.state; return j; }
  async rejoin() { const j = await api('/api/join', { code: this.code, token: this.token, name: this.name });
    this.state = j.state; return j; }
  async act(type, extra = {}) { const j = await api('/api/action',
    { code: this.code, token: this.token, type, ...extra }); this.state = j.state; return j.state; }
  async poll() { const j = await api(`/api/state?code=${this.code}&token=${this.token}`);
    this.state = j.state; return j.state; }
  me() { return this.state.players.find(p => p.id === this.state.meId); }
}
async function waitPhase(p, phases, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = await p.poll();
    if (phases.includes(s.phase)) return s;
    await sleep(300);
  }
  throw new Error('waitPhase timeout ' + phases + ' now ' + p.state.phase);
}
// 依基本策略粗略行動（測試用）
function decide(s, me) {
  const h = me.hands[s.turnHand]; if (!h) return 'stand';
  const up = s.dealer[0].r === 1 ? 11 : Math.min(s.dealer[0].r, 10);
  if (h.cards.length === 2 && h.cards[0].r === h.cards[1].r && (h.cards[0].r === 1 || h.cards[0].r === 8))
    return 'split';
  if (h.cards.length === 2 && h.total === 11) return 'double';
  if (h.total < 12) return 'hit';
  if (h.total <= 16 && up >= 7 && !h.soft) return h.cards.length === 2 && h.total === 16 && up >= 9 ? 'surrender' : 'hit';
  return 'stand';
}
async function playHand(players, opts = {}) {
  const host = players[0];
  // 下注
  for (const [i, p] of players.entries()) {
    await p.poll();
    await p.act('bet', { zone: 'main', amount: 100 });
    if (i === 0) { await p.act('bet', { zone: 'pair', amount: 50 });
      await p.act('bet', { zone: 'plus13', amount: 50 }); }
    if (i === 1) { await p.act('bet', { zone: 'minus13', amount: 50 });
      await p.act('bet', { zone: 'p213', amount: 50 });
      const target = p.state.players.find(x => x.id !== p.state.meId && !x.isAI);
      await p.act('bet', { zone: 'follow', targetId: target.id, amount: 50 }); }
  }
  let s = await host.poll();
  ok(s.players.filter(p => !p.isAI).every(p => p.bets.main === 100), '下注互見（主注同步）');
  for (let i = 0; i < 16 && !s.players.some(p => p.isAI && p.bets.main > 0); i++) {
    await sleep(300); s = await host.poll(); } // 電腦依序下注有節奏，等待第一位放籌碼
  ok(s.players.some(p => p.isAI && p.bets.main > 0), '電腦補位已下注');
  for (const p of players) await p.act('ready');
  s = await waitPhase(host, ['insurance', 'playing', 'settled']);
  if (s.phase === 'insurance') {
    ok(s.dealer[1] === null, '保險階段暗牌遮罩');
    for (const p of players) { await p.poll();
      if (p.me().hands.length) await p.act('insurance', { take: p === players[2] }); }
    s = await waitPhase(host, ['playing', 'settled']);
  }
  if (s.phase === 'playing') {
    ok(s.dealer[1] === null, '行動階段暗牌遮罩（client 收不到暗牌值）');
    // 斷線重連測試：玩家2 停止輪詢 1 秒後以 token 重連
    if (opts.reconnect) {
      const before = players[2].me().id;
      await players[2].rejoin();
      ok(players[2].me().id === before, '斷線重連回原座位');
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 90000) {
      s = await host.poll();
      if (s.phase === 'settled') break;
      if (s.phase !== 'playing') { await sleep(300); continue; }
      const cur = s.players[s.turnSeat];
      const actor = players.find(p => p.state.meId === cur.id);
      if (actor) {
        await actor.poll();
        if (opts.timeoutOnce && actor === players[1] && !opts._timedOut) {
          opts._timedOut = true;
          console.log('…等待行動逾時自動停牌（actionSec 已設 10 秒）');
          await sleep(11500);
          const s2 = await host.poll();
          ok(s2.phase === 'settled' || !s2.players[s2.turnSeat] || s2.players[s2.turnSeat].id !== cur.id
            || s2.turnHand !== s.turnHand, '行動逾時自動停牌');
          continue;
        }
        const action = decide(actor.state, actor.me());
        try { await actor.act('play', { action }); }
        catch (e) { await actor.act('play', { action: 'stand' }); }
      } else await sleep(400);
    }
  }
  s = await waitPhase(host, ['settled'], 30000);
  ok(!!s.review, '結算完成且有覆盤資料');
  ok(s.dealer.every(c => c !== null), '結算後暗牌揭露');
  const sumNet = s.review.players.reduce((a, p) => a + p.net, 0);
  ok(Math.abs(sumNet - s.review.teamNet) < 0.01, '全隊損益 = 逐人損益總和');
  for (const rp of s.review.players) {
    const pl = s.players.find(p => p.id === rp.id);
    if (Math.abs(pl.balance - rp.balance) > 0.01) ok(false, '餘額一致 ' + rp.name);
  }
  ok(true, '結算餘額一致');
  return s;
}
async function playOut(players, host) {
  let s = await waitPhase(host, ['insurance', 'playing', 'settled']);
  if (s.phase === 'insurance') {
    for (const p of players) { await p.poll();
      if (p.me().hands.length) await p.act('insurance', { take: false }); }
    s = await waitPhase(host, ['playing', 'settled']);
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    s = await host.poll();
    if (s.phase === 'settled') break;
    if (s.phase !== 'playing') { await sleep(300); continue; }
    const cur = s.players[s.turnSeat];
    const actor = cur && players.find(p => p.state.meId === cur.id);
    if (actor) { await actor.poll();
      try { await actor.act('play', { action: decide(actor.state, actor.me()) }); }
      catch (e) { await actor.act('play', { action: 'stand' }); } }
    else await sleep(350);
  }
  return waitPhase(host, ['settled'], 30000);
}
async function main() {
  const host = new Player('Wu'), p2 = new Player('朋友A'), p3 = new Player('朋友B');
  await host.create();
  ok(/^\d{6}$/.test(host.code), '開房產生 6 位邀請碼 ' + host.code);
  await p2.join(host.code); await p3.join(host.code);
  let s = await host.poll();
  ok(s.players.filter(p => !p.isAI).length === 3, '3 位真人入座');
  ok(s.players.filter(p => p.isAI).length === 2, '電腦補位 2 位（共 5 席）');
  ok(s.players.filter(p => p.isAI).every(p => p.tag && p.moodLabel), '電腦有人格與情緒標籤');
  // 隊友自行加碼
  const balBefore = p2.me().balance;
  await p2.act('topup', { mode: 'add', amount: 5000 });
  ok(p2.me().balance === balBefore + 5000, '隊友自行加碼');
  // 聊天
  await p3.act('chat', { text: '一起打莊家！' });
  s = await host.poll();
  ok(s.chat.some(c => c.text.includes('一起打莊家')), '同桌聊天同步');
  // 房主設定：行動時限 10 秒（測逾時）、目標、配合度
  await host.act('settings', { actionSec: 10, goal: 'team', coop: 'majority' });
  // 長按清除單區（clearZone API）
  await host.act('bet', { zone: 'pair', amount: 50 });
  await host.act('clearZone', { zone: 'pair' });
  ok(host.me().bets.pair === 0, '清除單一下注區');
  ok('cutAt' in host.state && 'discardCount' in host.state && 'bufferCount' in host.state
    && 'runningCount' in host.state && 'unknownRankCounts' in host.state, '牌靴/CSM 狀態欄位齊全');
  ok(host.state.settings.actionSec === 10, '房主設定行動時限');
  // 連打多局，直到逾時與重連都被實際觸發（莊家 BJ 會跳過行動階段）
  const opts = { reconnect: true, timeoutOnce: true };
  let hands = 0;
  while (hands < 8 && !(opts._timedOut && hands >= 2)) {
    if (hands > 0) { await host.act('next').catch(() => {});
      s = await waitPhase(host, ['betting']);
      if (hands === 1) { ok(s.phase === 'betting', '房主開下一局');
        ok(s.players.filter(p => !p.isAI).every(p => p.bets.main === 0 && p.bets.pair === 0),
          '結算後注區清空、真人不自動沿用');
        // 電腦依序重新下注（等待節奏完成）
        let aiBet = false;
        for (let i = 0; i < 20 && !aiBet; i++) { await sleep(300); s = await host.poll();
          aiBet = s.players.filter(p => p.isAI).every(p => p.bets.main > 0 || p.resting); }
        ok(aiBet, '電腦依序重新下注');
        // 重複下注：房主上一局 main100+pair50+plus13 50
        await host.act('repeat');
        const hb = host.me().bets;
        ok(hb.main === 100 && hb.pair === 50 && hb.plus13 === 50,
          '重複下注金額正確 ' + JSON.stringify(hb));
        await host.act('clear'); } }
    await playHand([host, p2, p3], opts);
    hands++;
  }
  ok(!!opts._timedOut, '行動逾時情境已實際觸發');
  ok(host.state.round >= 2, '完整打完 ' + hands + ' 局，局數=' + host.state.round);
  // 互動感：檯邊話事件（氣泡用，不進聊天頻道）＋跨局故事記憶
  s = await host.poll();
  ok(Array.isArray(s.talk) && s.talk.length > 0, '檯邊話事件已產生 ' + (s.talk || []).length + ' 則');
  ok(s.talk.every(t => t.text && t.cat && t.pri >= 1 && t.pri <= 3 && t.seatId),
    '檯邊話欄位齊全（text/cat/pri/seatId）');
  ok(Object.keys(s.talkStats || {}).length >= 3,
    '檯邊話多類觸發 ' + Object.keys(s.talkStats || {}).join(','));
  ok(!s.chat.some(c => s.talk.some(t => t.text === c.text)), '電腦話不刷聊天頻道');
  ok(s.story && s.story.totals && Object.keys(s.story.totals).length >= 3, '跨局故事記憶存房間狀態');
  // 轉房主 + 踢人
  await host.act('next').catch(() => {});
  await host.poll();
  const p3id = host.state.players.find(p => p.name === '朋友B').id;
  await host.act('transfer', { targetId: p2.me().id });
  s = await p2.poll(); ok(s.hostId === p2.me().id, '轉房主');
  await p2.act('kick', { targetId: p3id });
  s = await p2.poll();
  ok(!s.players.some(p => p.id === p3id), '房主踢人');
  // CSM 餵機：新房設每局回收，打一局後應進 feeding，跳過後回 betting 且整理區歸零
  const h2 = new Player('CSM房主');
  await h2.create();
  await h2.act('settings', { tableType: 'csm', csmFeed: 0, goal: 'research', selectiveHypothesis: true });
  ok(h2.state.settings.csmFeed === 0 && h2.state.settings.goal === 'research', 'CSM 門檻與研究目標設定');
  await playHand([h2], {});
  let s2 = await h2.poll();
  ok(s2.pendingEvent === 'feed', 'CSM 結算後待餵機');
  ok(s2.discardCount > 0, 'CSM 整理區累積棄牌 ' + s2.discardCount + ' 張');
  ok(s2.review.players.every(x => 'expected' in x && 'luck' in x), '覆盤含期望與運氣殘差');
  await h2.act('next');
  s2 = await h2.poll();
  ok(s2.phase === 'feeding', '進入餵機動畫階段');
  await h2.act('skipEvent');
  s2 = await h2.poll();
  ok(s2.phase === 'betting' && s2.discardCount === 0 && s2.bufferCount > 0,
    '跳過餵機後整理區歸零、緩衝 ' + s2.bufferCount + ' 張');
  // ===== 休息一局 =====
  // A) 2 真人+電腦：下注後休息退注、休息中不可下注/不可被押、取消休息、再休息後隊友照常打
  const r1 = new Player('休息者'), r2 = new Player('隊友C');
  await r1.create(); await r2.join(r1.code);
  const r1Bal0 = r1.me().balance;
  await r1.act('bet', { zone: 'main', amount: 100 });
  await r1.act('bet', { zone: 'pair', amount: 50 });
  await r1.act('bet', { zone: 'follow', targetId: r2.me().id, amount: 50 });
  await r1.act('rest', { resting: true });
  ok(r1.me().resting === true && r1.me().ready === true, '休息狀態＋視為已準備');
  const rb = r1.me().bets;
  ok(rb.main === 0 && rb.pair === 0 && rb.plus13 === 0 && rb.minus13 === 0 && rb.p213 === 0
    && Object.keys(rb.follow).length === 0, '休息退回全部下注（主注/邊注/押隊友）');
  ok(r1.me().balance === r1Bal0, '休息退注後餘額不變');
  let restBetErr = false;
  try { await r1.act('bet', { zone: 'main', amount: 100 }); } catch (e) { restBetErr = true; }
  ok(restBetErr, '休息中不可下注');
  let followRestErr = false;
  try { await r2.act('bet', { zone: 'follow', targetId: r1.me().id, amount: 50 }); }
  catch (e) { followRestErr = true; }
  ok(followRestErr, '不可押休息中的隊友');
  s = await r1.poll();
  ok(s.talk.some(t => t.cat.startsWith('rest')), '隊友對休息有檯邊話反應 ' +
    (s.talk.filter(t => t.cat.startsWith('rest')).map(t => t.cat + ':' + t.text).join(' | ') || '無'));
  ok(!s.chat.some(c => s.talk.some(t => t.text === c.text)), '休息反應不刷聊天頻道');
  ok(s.phase === 'betting', '隊友未準備時休息不提前發牌（可取消）');
  await r1.act('rest', { resting: false });
  ok(r1.me().resting === false && r1.me().ready === false, '取消休息回到下注');
  await r1.act('bet', { zone: 'main', amount: 100 });
  ok(r1.me().bets.main === 100, '取消休息後可重新下注');
  await r1.act('rest', { resting: true });
  ok(r1.me().bets.main === 0 && r1.me().resting, '再次休息再次退注');
  await r2.act('bet', { zone: 'main', amount: 100 });
  await r2.act('ready');
  s = await waitPhase(r1, ['insurance', 'playing', 'settled']);
  ok(r1.me().hands.length === 0, '休息者不發牌');
  ok(s.dealer.length === 2 && s.players.some(p => p.id !== r1.me().id && p.hands.length > 0),
    '其他玩家照常發牌（牌序自然改變）');
  s = await playOut([r1, r2], r1);
  const r1Review = s.review.players.find(x => x.id === r1.me().id);
  ok(r1Review.resting === true && r1Review.hands.length === 0 && r1Review.net === 0
    && r1Review.decisions.length === 0, '休息局覆盤標示休息、無個人損益與決策評分');
  ok(r1.me().balance === r1Bal0, '休息局結算餘額不變');
  // 下一局自動恢復下注
  await r1.act('next');
  s = await waitPhase(r1, ['betting']);
  ok(r1.me().resting === false, '下一局休息自動解除');
  await r1.act('bet', { zone: 'main', amount: 100 }); await r1.act('ready');
  await r2.act('bet', { zone: 'main', amount: 100 }); await r2.act('ready');
  s = await waitPhase(r1, ['insurance', 'playing', 'settled']);
  ok(r1.me().hands.length === 1 && r1.me().hands[0].cards.length === 2, '下一局恢復下注並發牌');
  await playOut([r1, r2], r1);

  // B) 全桌休息（無電腦補位）：不發牌、不空轉；房主直接發牌被擋；取消休息下注後正常發牌
  const h3 = new Player('全桌休息房主');
  await h3.create();
  await h3.act('settings', { aiFill: false });
  await h3.act('rest', { resting: true });
  await sleep(1300);
  s = await h3.poll();
  ok(s.phase === 'betting' && s.noBetWait === true && s.dealer.length === 0 && s.round === 0,
    '全桌休息不發牌不空轉（noBetWait）');
  let dealErr = false;
  try { await h3.act('deal'); } catch (e) { dealErr = true; }
  ok(dealErr, '全桌休息時房主直接發牌被擋並提示');
  await h3.act('rest', { resting: false });
  await h3.act('bet', { zone: 'main', amount: 100 });
  await h3.act('ready');
  s = await waitPhase(h3, ['insurance', 'playing', 'settled']);
  ok(h3.me().hands.length === 1, '取消休息下注後正常發牌');
  await playOut([h3], h3);

  // C) 單人＋電腦補位休息：視為已準備不阻塞，電腦照常打完一局
  const h4 = new Player('單人休息');
  await h4.create();
  const h4Bal0 = h4.me().balance;
  await h4.act('rest', { resting: true });
  s = await waitPhase(h4, ['insurance', 'playing', 'settled']);
  ok(h4.me().hands.length === 0 && s.players.some(p => p.isAI && p.hands.length > 0),
    '單人休息不阻塞發牌、電腦照常打');
  s = await playOut([h4], h4);
  const h4Review = s.review.players.find(x => x.id === h4.me().id);
  ok(h4Review.resting === true && h4Review.net === 0 && h4.me().balance === h4Bal0,
    '單人休息局結算無個人損益');

  console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('測試錯誤', e); process.exit(1); });
