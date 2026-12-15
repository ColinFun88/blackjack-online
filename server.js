// 21 點連線同桌版 — Render 免費版獨立伺服器（零外部依賴，Node 內建 http）
// 同步：前端短輪詢（約 700ms）+ POST 動作。伺服器權威發牌結算，莊家暗牌遮罩。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BET_MS = 20000, INS_MS = 15000, SETTLE_MS = 9000;
const rooms = new Map();
const uid = () => crypto.randomBytes(8).toString('hex');
const now = () => Date.now();
const r2 = n => Math.round(n * 100) / 100;
function roomCode(){ let c; do{ c = String(Math.floor(100000 + Math.random()*900000)); }while(rooms.has(c)); return c; }

// ---------- 牌與點數 ----------
function newShoe(){
  const shoe = [];
  for(let d=0; d<6; d++) for(const s of ['S','H','D','C']) for(let r=1; r<=13; r++) shoe.push({r, s});
  for(let i=shoe.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [shoe[i],shoe[j]]=[shoe[j],shoe[i]]; }
  return shoe;
}
const val = c => c.r===1?11:Math.min(c.r,10);
function handVal(cards){
  let t=0, aces=0;
  for(const c of cards){ t+=val(c); if(c.r===1) aces++; }
  let soft = aces>0;
  while(t>21 && aces>0){ t-=10; aces--; }
  if(aces===0) soft=false;
  return {total:t, soft, bust:t>21, bj:cards.length===2&&t===21};
}
const isPairCards = cards => cards.length===2 && val(cards[0])===val(cards[1]);

// 基本策略（S17 基準，H17 微調）：回傳 H/S/D/P/R
function basicAction(cards, up, canDouble, canSplit, canSurrender, hitSoft17){
  const {total, soft} = handVal(cards);
  const u = val(up);
  if(canSplit && isPairCards(cards)){
    const p = val(cards[0]);
    if(p===11 || p===8) return 'P';
    if(p===10 || p===5) { /* 不分 */ }
    else if(p===4){ if(u===5||u===6) return 'P'; }
    else if(p===2||p===3||p===7){ if(u<=7) return 'P'; }
    else if(p===6){ if(u<=6) return 'P'; }
    else if(p===9){ if(u!==7 && u!==10 && u!==11) return 'P'; }
    if(p===5){ /* 當 10 點打 */ }
    else if(p!==10 && p!==5 && !(p===4) && total>=12 && total<=16 && u>=7) { /* 落入硬點邏輯 */ }
  }
  if(canSurrender && !soft){
    if(total===16 && u>=9) return 'R';
    if(total===15 && u===10) return 'R';
    if(hitSoft17 && total===17 && u===11) return 'R';
  }
  if(soft){
    if(total>=20) return 'S';
    if(total===19) return (hitSoft17 && u===6 && canDouble) ? 'D' : 'S';
    if(total===18){ if(u>=3&&u<=6) return canDouble?'D':'S'; if(u===2||u===7||u===8) return 'S'; return 'H'; }
    if(total===17) return (u>=3&&u<=6&&canDouble)?'D':'H';
    if(total===15||total===16) return (u>=4&&u<=6&&canDouble)?'D':'H';
    return (u===5||u===6)&&canDouble?'D':'H'; // 軟13/14
  }
  if(total>=17) return 'S';
  if(total>=13) return u<=6?'S':'H';
  if(total===12) return (u>=4&&u<=6)?'S':'H';
  if(total===11) return canDouble?'D':'H';
  if(total===10) return (u<=9&&canDouble)?'D':'H';
  if(total===9) return (u>=3&&u<=6&&canDouble)?'D':'H';
  return 'H';
}

// ---------- AI 人格 ----------
const PERSONAS = [
  {key:'azhe', name:'阿哲（電腦）', tag:'氣勢派'},
  {key:'xiaolin', name:'小琳（電腦）', tag:'穩健派'},
  {key:'datong', name:'大同（電腦）', tag:'追輸派'},
  {key:'mia', name:'Mia（電腦）', tag:'迷信派'},
];
function makeAI(i){
  const p = PERSONAS[i % 4];
  return {id:uid(), token:null, name:p.name, persona:p.key, tag:p.tag, balance:10000,
    bets:emptyBets(), ready:true, isAI:true, lastSeen:now(), hands:[], insurance:0, evenMoney:false,
    mood:0, streak:0, lastNet:0, decisions:[]};
}
function emptyBets(){ return {main:0, pair:0, plus13:0, minus13:0, p213:0, follow:{}}; }
const betTotal = p => p.bets.main+p.bets.pair+p.bets.plus13+p.bets.minus13+p.bets.p213
  + Object.values(p.bets.follow||{}).reduce((a,b)=>a+b,0);
const moodLabel = m => m>=2?'上頭':m===1?'順風':m<=-2?'低潮':m===-1?'懊惱':'冷靜';

function aiPlaceBets(room, ai){
  ai.bets = emptyBets(); ai.ready = true;
  if(ai.balance < 200) ai.balance += 10000;
  let main = 100;
  const goal = room.settings.goal, coop = room.settings.coop;
  const conserve = (goal==='survival'||goal==='conserve');
  if(ai.persona==='azhe'){ // 連贏滾注
    if(ai.streak>=3) main=600; else if(ai.streak===2) main=300; else if(ai.streak===1) main=200;
    else if(ai.streak<=-2) main=50;
  } else if(ai.persona==='xiaolin'){ main=100; if(ai.streak<=-3) main=50; }
  else if(ai.persona==='datong'){ // 追輸加倍
    if(ai.streak<=-1) main=Math.min(100*Math.pow(2,-ai.streak), 1600);
    if(ai.mood<=-2) main=Math.min(main*1.5, 2000);
  } else if(ai.persona==='mia'){ main = ai.mood>=1?188:88; }
  if(conserve && coop!=='autonomous') main=Math.min(main, coop==='obey'?150:300);
  if(goal==='chase' && coop!=='autonomous') main=Math.round(main*1.5);
  if(coop==='obey') main=Math.min(main,300);
  main=Math.max(room.settings.minBet, Math.min(main, room.settings.maxBet, ai.balance));
  ai.bets.main = main;
  const sideP = ai.persona==='mia'?0.55:ai.persona==='azhe'?(ai.streak>=1?0.35:0.15):ai.persona==='datong'?(ai.mood<=-1?0.3:0.12):0.05;
  if(!(conserve && coop==='obey') && Math.random()<sideP){
    const zones=['pair','plus13','minus13','p213'];
    const z=zones[Math.floor(Math.random()*zones.length)];
    ai.bets[z]=Math.min(50, ai.balance-main);
    if(ai.persona==='mia' && Math.random()<0.4) ai.bets.pair=Math.min(50, ai.balance-main-ai.bets[z]);
  }
  // 保護關鍵隊友：押注額最高的真人隊友
  if(goal==='protect' && coop!=='autonomous'){
    const humans=room.players.filter(p=>!p.isAI && p.bets.main>0).sort((a,b)=>b.bets.main-a.bets.main);
    if(humans[0]) ai.bets.follow[humans[0].id]=50;
  }
  if(betTotal(ai)>ai.balance) ai.bets.main=Math.max(0, ai.balance-(betTotal(ai)-ai.bets.main));
}
function aiDecide(room, ai, hand){
  const up=room.dealer[0];
  const canD=hand.cards.length===2 && !hand.fromAces && ai.balance>=committed(ai)+hand.bet;
  const canP=isPairCards(hand.cards) && ai.hands.length<4 && !hand.fromAces && ai.balance>=committed(ai)+hand.bet;
  const canR=hand.cards.length===2 && ai.hands.length===1 && !hand.split;
  let act=basicAction(hand.cards, up, canD, canP, canR, room.settings.hitSoft17);
  const coop=room.settings.coop;
  let devP = coop==='obey'?0 : ai.persona==='datong'?0.16 : ai.persona==='mia'?0.14 : ai.persona==='azhe'?0.07:0.02;
  if(ai.mood<=-2 && ai.persona==='datong') devP+=0.12;
  if(ai.mood>=2 && ai.persona==='mia') devP+=0.08;
  if(coop==='majority') devP*=0.5;
  if(Math.random()<devP){
    const {total}=handVal(hand.cards);
    if(act==='S' && total<=18) act='H';
    else if(act==='H' && total>=14) act='S';
    else if(act==='R') act='H';
  }
  return act;
}
const committed = p => p.hands.reduce((a,h)=>a+h.bet,0) + p.insurance;

// ---------- 房間 ----------
function createRoom(hostName){
  const host={id:uid(), token:uid(), name:hostName||'房主', balance:10000, bets:emptyBets(),
    ready:false, isAI:false, lastSeen:now(), hands:[], insurance:0, evenMoney:false, mood:0, streak:0, lastNet:0, decisions:[]};
  const room={code:roomCode(), hostId:host.id, players:[host], phase:'betting', shoe:newShoe(),
    round:0, chat:[], history:[], dealer:[], turnSeat:-1, turnHand:0, turnDeadline:null,
    deadline:null, nextAt:null, aiAt:0, paused:false, created:now(), review:null, goalLocked:null,
    settings:{tableType:'shoe', hitSoft17:false, minBet:10, maxBet:5000, actionSec:30,
      allowTopup:true, aiFill:true, goal:'team', coop:'majority', teaching:false}};
  rooms.set(room.code, room); syncAI(room); newHand(room);
  return {room, host};
}
function syncAI(room){
  const humans=room.players.filter(p=>!p.isAI).length;
  const want=room.settings.aiFill ? Math.max(0,5-humans) : 0;
  let ais=room.players.filter(p=>p.isAI);
  const used=new Set(ais.map(a=>a.persona));
  while(ais.length<want){
    const idx=PERSONAS.findIndex(p=>!used.has(p.key));
    const ai=makeAI(idx>=0?idx:ais.length); used.add(ai.persona);
    room.players.push(ai); ais.push(ai);
  }
  while(ais.length>want){ const ai=ais.pop(); room.players=room.players.filter(p=>p!==ai); }
}
function draw(room){
  if(room.shoe.length<10) room.shoe=newShoe();
  return room.shoe.pop();
}
function newHand(room){
  if(room.settings.tableType==='csm') room.shoe=newShoe(); // CSM 簡化：每局回收重洗
  else if(room.shoe.length<60) room.shoe=newShoe();
  room.phase='betting'; room.dealer=[]; room.deadline=null; room.turnSeat=-1; room.review=null; room.goalLocked=null;
  for(const p of room.players){
    p.hands=[]; p.insurance=0; p.evenMoney=false; p.decisions=[];
    p.bets=emptyBets(); p.ready=p.isAI;
    if(p.isAI) aiPlaceBets(room,p);
  }
}
function startDeal(room){
  if(room.phase!=='betting') return;
  room.goalLocked=room.settings.goal;
  room.deadline=null;
  const active=room.players.filter(p=>p.bets.main>0);
  for(const p of room.players) p.hands = p.bets.main>0
    ? [{cards:[], bet:p.bets.main, doubled:false, split:false, fromAces:false, done:false, result:null, net:0}] : [];
  for(const p of active) p.hands[0].cards.push(draw(room));
  room.dealer=[draw(room)];
  for(const p of active) p.hands[0].cards.push(draw(room));
  room.dealer.push(draw(room)); // 暗牌
  const up=room.dealer[0];
  if(up.r===1){ room.phase='insurance'; room.deadline=now()+INS_MS; aiInsurance(room); }
  else if(val(up)===10 && handVal(room.dealer).bj){ revealAndSettle(room); }
  else beginPlay(room);
}
function aiInsurance(room){
  for(const p of room.players){
    if(!p.isAI || !p.hands.length) continue;
    const bj=handVal(p.hands[0].cards).bj;
    if(bj && (p.persona==='xiaolin'||p.persona==='mia'||room.settings.coop==='obey')) p.evenMoney=true;
    else if(p.persona==='datong' && p.mood<=-1) p.insurance=Math.floor(p.bets.main/2);
    else if(p.persona==='mia' && Math.random()<0.3) p.insurance=Math.floor(p.bets.main/2);
    p.ready=true;
  }
  for(const p of room.players) if(!p.isAI) p.ready=false;
}
function afterInsurance(room){
  if(handVal(room.dealer).bj){ revealAndSettle(room); return; }
  beginPlay(room);
}
function beginPlay(room){
  room.phase='playing'; room.deadline=null;
  room.turnSeat=-1; room.turnHand=0;
  advanceTurn(room);
}
function currentPlayer(room){ return room.players[room.turnSeat]||null; }
function handFinished(h){ const v=handVal(h.cards); return h.done||v.bust||v.total===21; }
function advanceTurn(room){
  // 找下一個未完成的手
  while(true){
    if(room.turnSeat<0){ room.turnSeat=0; room.turnHand=0; }
    const p=currentPlayer(room);
    if(!p){ dealerPlay(room); return; }
    if(!p.hands.length || room.turnHand>=p.hands.length){ room.turnSeat++; room.turnHand=0; continue; }
    const h=p.hands[room.turnHand];
    if(handFinished(h)){ h.done=true; room.turnHand++; continue; }
    if(h.cards.length===1){ h.cards.push(draw(room)); if(h.fromAces){ h.done=true; room.turnHand++; continue; } }
    break;
  }
  room.turnDeadline=now()+room.settings.actionSec*1000;
  room.aiAt=now()+900+Math.random()*900;
}
function applyAction(room, p, act){
  const h=p.hands[room.turnHand]; if(!h) return '沒有進行中的手牌';
  const up=room.dealer[0];
  const canD=h.cards.length===2 && !h.fromAces && p.balance>=committed(p)+h.bet;
  const canP=isPairCards(h.cards) && p.hands.length<4 && !h.fromAces && p.balance>=committed(p)+h.bet;
  const canR=h.cards.length===2 && p.hands.length===1 && !h.split;
  const basic=basicAction(h.cards, up, canD, canP, canR, room.settings.hitSoft17);
  const map={hit:'H',stand:'S',double:'D',split:'P',surrender:'R'};
  const code=map[act]; if(!code) return '未知行動';
  if(code==='D'&&!canD) return '不能加倍（餘額不足或已要牌）';
  if(code==='P'&&!canP) return '不能分牌';
  if(code==='R'&&!canR) return '不能投降';
  p.decisions.push({cards:h.cards.map(c=>({...c})), up:{...up}, action:code, basic, deviated:code!==basic});
  if(code==='H'){ h.cards.push(draw(room)); }
  else if(code==='S'){ h.done=true; }
  else if(code==='D'){ h.bet*=2; h.doubled=true; h.cards.push(draw(room)); h.done=true; }
  else if(code==='R'){ h.surrendered=true; h.done=true; }
  else if(code==='P'){
    const aces=h.cards[0].r===1;
    const nh={cards:[h.cards.pop()], bet:h.bet, doubled:false, split:true, fromAces:aces, done:false, result:null, net:0};
    h.split=true; h.fromAces=aces;
    p.hands.splice(room.turnHand+1,0,nh);
    h.cards.push(draw(room));
    if(aces){ h.done=true; }
  }
  if(handFinished(h)) h.done=true;
  if(h.done){ room.turnHand++; advanceTurn(room); }
  else { room.turnDeadline=now()+room.settings.actionSec*1000; room.aiAt=now()+800+Math.random()*800; }
  return null;
}
function dealerPlay(room){
  room.phase='dealer'; room.turnSeat=-1; room.turnDeadline=null;
  const anyAlive=room.players.some(p=>p.hands.some(h=>!handVal(h.cards).bust&&!h.surrendered));
  if(anyAlive){
    while(true){
      const v=handVal(room.dealer);
      if(v.total<17 || (v.total===17&&v.soft&&room.settings.hitSoft17)) room.dealer.push(draw(room));
      else break;
    }
  }
  settle(room);
}
function revealAndSettle(room){ room.phase='dealer'; settle(room); }

function sideProfit(p, dealerUp){
  const cards=p.hands.length?p.hands[0].cards.slice(0,2):[];
  const rows=[]; let net=0;
  if(cards.length<2) return {net:0,rows};
  const sum=(cards[0].r===1?1:Math.min(cards[0].r,10))+(cards[1].r===1?1:Math.min(cards[1].r,10));
  const pair=cards[0].r===cards[1].r;
  const add=(zone,amt,mult)=>{ if(amt>0){ const profit=r2(amt*mult); net+=profit; rows.push({zone,amt,mult,profit}); } };
  add('pair', p.bets.pair, pair?11:-1);
  add('plus13', p.bets.plus13, sum>13?1:-1);
  const aces=cards[0].r===1&&cards[1].r===1;
  add('minus13', p.bets.minus13, aces?7:(sum<13?1:-1));
  if(p.bets.p213>0){
    const three=[...cards,dealerUp];
    const ranks=three.map(c=>c.r).sort((a,b)=>a-b);
    const flush=three.every(c=>c.s===three[0].s);
    const trips=ranks[0]===ranks[2];
    const straight=(ranks[2]-ranks[0]===2&&new Set(ranks).size===3)||(ranks[0]===1&&ranks[1]===12&&ranks[2]===13);
    const mult=trips&&flush?100:straight&&flush?40:trips?30:straight?10:flush?5:-1;
    add('p213', p.bets.p213, mult);
  }
  return {net:r2(net), rows};
}
function settle(room){
  const dv=handVal(room.dealer);
  const review={round:room.round+1, dealer:room.dealer.map(c=>({...c})), dealerTotal:dv.total,
    dealerBj:dv.bj, goal:room.goalLocked, players:[], teamNet:0};
  // 先算每人主注淨利（押隊友要用）
  const mainNet={}, mainBet={};
  for(const p of room.players){
    let net=0, bet=0;
    for(const h of p.hands){
      const v=handVal(h.cards); bet+=h.bet;
      if(h.surrendered){ h.net=-h.bet/2; h.result='投降'; }
      else if(p.evenMoney && v.bj && p.hands.length===1){ h.net=h.bet; h.result='Even Money'; }
      else if(v.bj && !h.split && !dv.bj){ h.net=h.bet*1.5; h.result='Blackjack'; }
      else if(v.bust){ h.net=-h.bet; h.result='爆牌'; }
      else if(dv.bj){ h.net=(v.bj&&!h.split)?0:-h.bet; h.result=(v.bj&&!h.split)?'和局':'莊家BJ'; }
      else if(dv.bust){ h.net=h.bet; h.result='莊家爆牌'; }
      else if(v.total>dv.total){ h.net=h.bet; h.result='贏'; }
      else if(v.total<dv.total){ h.net=-h.bet; h.result='輸'; }
      else { h.net=0; h.result='和局'; }
      h.net=r2(h.net); net+=h.net;
    }
    mainNet[p.id]=r2(net); mainBet[p.id]=bet;
  }
  for(const p of room.players){
    let net=mainNet[p.id];
    const rows=[];
    if(p.insurance>0){ const profit=dv.bj?p.insurance*2:-p.insurance; net+=profit;
      rows.push({zone:'insurance',amt:p.insurance,mult:dv.bj?2:-1,profit}); }
    const side=sideProfit(p, room.dealer[0]); net+=side.net; rows.push(...side.rows);
    for(const [tid,amt] of Object.entries(p.bets.follow||{})){
      if(amt<=0) continue;
      const roi=mainBet[tid]>0?Math.max(-1,Math.min(1.5,mainNet[tid]/mainBet[tid])):0;
      const profit=r2(amt*roi); net+=profit;
      const t=room.players.find(x=>x.id===tid);
      rows.push({zone:'follow',target:t?t.name:'隊友',amt,mult:r2(roi),profit});
    }
    net=r2(net);
    p.balance=r2(p.balance+net); p.lastNet=net;
    if(p.hands.length){
      if(net>0){ p.streak=p.streak>0?p.streak+1:1; } else if(net<0){ p.streak=p.streak<0?p.streak-1:-1; }
      p.mood=Math.max(-2,Math.min(2, p.streak>=3?2:p.streak>=1?1:p.streak<=-3?-2:p.streak<=-1?-1:0));
    }
    review.teamNet=r2(review.teamNet+net);
    review.players.push({id:p.id,name:p.name,isAI:p.isAI,net,balance:p.balance,
      hands:p.hands.map(h=>({cards:h.cards,total:handVal(h.cards).total,bet:h.bet,result:h.result,net:h.net})),
      rows, decisions:p.decisions});
  }
  room.round++; room.review=review;
  room.history.push({round:room.round, teamNet:review.teamNet, dealerTotal:dv.total});
  if(room.history.length>100) room.history.shift();
  room.phase='settled'; room.nextAt=now()+SETTLE_MS; room.deadline=null;
}
function tick(room){
  if(room.paused) return;
  const t=now();
  if(room.phase==='betting'){
    const humans=room.players.filter(p=>!p.isAI);
    if(humans.length && humans.every(p=>p.ready)) startDeal(room);
    else if(room.deadline && t>=room.deadline) startDeal(room);
  } else if(room.phase==='insurance'){
    const humans=room.players.filter(p=>!p.isAI&&p.hands.length);
    if(humans.every(p=>p.ready) || (room.deadline&&t>=room.deadline)) afterInsurance(room);
  } else if(room.phase==='playing'){
    const p=currentPlayer(room); if(!p) return;
    const offline=!p.isAI && t-p.lastSeen>8000;
    if(p.isAI || offline){
      if(t>=room.aiAt){
        const h=p.hands[room.turnHand];
        const act=p.isAI?aiDecide(room,p,h)
          :basicAction(h.cards,room.dealer[0],h.cards.length===2&&p.balance>=committed(p)+h.bet,
              isPairCards(h.cards)&&p.hands.length<4&&p.balance>=committed(p)+h.bet,
              h.cards.length===2&&p.hands.length===1,room.settings.hitSoft17);
        applyAction(room,p,{H:'hit',S:'stand',D:'double',P:'split',R:'surrender'}[act]);
      }
    } else if(room.turnDeadline && t>=room.turnDeadline){
      applyAction(room,p,'stand'); // 逾時自動停牌
    }
  } else if(room.phase==='settled' && room.nextAt && t>=room.nextAt){
    syncAI(room); newHand(room);
  }
}
setInterval(()=>{ for(const room of rooms.values()){ try{tick(room);}catch(e){} }
  // 清理 6 小時無活動房間
  const t=now(); for(const [code,room] of rooms) if(t-room.created>6*3600*1000 &&
    room.players.every(p=>p.isAI||t-p.lastSeen>3600*1000)) rooms.delete(code);
},500);

// 未知池組成（剩餘牌靴＋暗牌，不洩漏暗牌值）：以點數計 A,2..9,10
function unknownCounts(room){
  const c=Array(10).fill(0);
  const add=card=>{ c[card.r===1?0:Math.min(card.r,10)-1]++; };
  for(const card of room.shoe) add(card);
  if((room.phase==='insurance'||room.phase==='playing') && room.dealer.length>=2) add(room.dealer[1]);
  return c;
}
function publicState(room, me){
  tick(room); const t=now();
  const hideHole=(room.phase==='insurance'||room.phase==='playing');
  return {
    code:room.code, phase:room.phase, hostId:room.hostId, round:room.round,
    settings:room.settings, goalLocked:room.goalLocked, paused:room.paused,
    deadline:room.deadline, turnDeadline:room.turnDeadline, serverNow:t,
    turnSeat:room.turnSeat, turnHand:room.turnHand,
    dealer:room.dealer.map((c,i)=> (i===1&&hideHole)?null:c),
    dealerTotal:hideHole?val(room.dealer[0]):(room.dealer.length?handVal(room.dealer).total:null),
    unknownCounts:unknownCounts(room), shoeLeft:room.shoe.length,
    players:room.players.map(p=>({id:p.id,name:p.name,isAI:p.isAI,persona:p.persona||null,tag:p.tag||null,
      balance:p.balance,bets:p.bets,ready:p.ready,insurance:p.insurance,evenMoney:p.evenMoney,
      mood:p.mood,streak:p.streak,moodLabel:moodLabel(p.mood),lastNet:p.lastNet,
      online:p.isAI||(t-p.lastSeen<6000),isHost:p.id===room.hostId,
      hands:p.hands.map(h=>({cards:h.cards,total:handVal(h.cards).total,soft:handVal(h.cards).soft,
        bet:h.bet,doubled:!!h.doubled,split:!!h.split,done:!!h.done,result:h.result,net:h.net,
        bj:handVal(h.cards).bj,bust:handVal(h.cards).bust}))})),
    meId:me?me.id:null,
    review:room.phase==='settled'?room.review:null,
    history:room.history.slice(-30),
    chat:room.chat.slice(-50),
  };
}

// ---------- HTTP ----------
function send(res, code, obj){ res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(obj)); }
function readBody(req){ return new Promise(r=>{ let d=''; req.on('data',c=>d+=c);
  req.on('end',()=>{ try{r(JSON.parse(d||'{}'))}catch{r({})} }); }); }
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml'};
const server=http.createServer(async (req,res)=>{
  const url=new URL(req.url,'http://x');
  try{
    if(url.pathname==='/api/create'&&req.method==='POST'){
      const b=await readBody(req); const {room,host}=createRoom(String(b.name||'房主').slice(0,12));
      return send(res,200,{code:room.code,token:host.token,state:publicState(room,host)});
    }
    if(url.pathname==='/api/join'&&req.method==='POST'){
      const b=await readBody(req); const room=rooms.get(String(b.code||''));
      if(!room) return send(res,404,{error:'找不到房間，請確認邀請碼（伺服器重啟後需重新開房）'});
      tick(room);
      if(b.token){ const p=room.players.find(x=>x.token===b.token);
        if(p){ p.lastSeen=now(); return send(res,200,{code:room.code,token:p.token,state:publicState(room,p)}); } }
      if(room.players.filter(p=>!p.isAI).length>=5) return send(res,403,{error:'房間真人已滿（5 人）'});
      const p={id:uid(),token:uid(),name:String(b.name||'玩家').slice(0,12),balance:10000,bets:emptyBets(),
        ready:false,isAI:false,lastSeen:now(),hands:[],insurance:0,evenMoney:false,mood:0,streak:0,lastNet:0,decisions:[]};
      room.players.push(p);
      if(room.phase==='betting') syncAI(room);
      return send(res,200,{code:room.code,token:p.token,state:publicState(room,p)});
    }
    if(url.pathname==='/api/state'){
      const room=rooms.get(url.searchParams.get('code')||'');
      if(!room) return send(res,404,{error:'房間不存在（伺服器可能已重啟，請重新開房）'});
      const me=room.players.find(p=>p.token===url.searchParams.get('token'));
      if(me) me.lastSeen=now();
      return send(res,200,{state:publicState(room,me)});
    }
    if(url.pathname==='/api/action'&&req.method==='POST'){
      const b=await readBody(req); const room=rooms.get(String(b.code||''));
      if(!room) return send(res,404,{error:'房間不存在'});
      tick(room);
      const me=room.players.find(p=>p.token===b.token);
      if(!me) return send(res,403,{error:'座位不存在，請重新加入'});
      me.lastSeen=now();
      const isHost=me.id===room.hostId;
      const err=m=>send(res,400,{error:m});
      const S=room.settings;
      switch(b.type){
        case 'bet': {
          if(room.phase!=='betting') return err('已封盤');
          const zone=b.zone, amt=Math.floor(Number(b.amount)||0);
          if(amt<=0) return err('金額錯誤');
          if(zone==='follow'){
            const target=room.players.find(p=>p.id===b.targetId);
            if(!target||target===me) return err('押隊友對象錯誤');
            if(betTotal(me)+amt>me.balance) return err('餘額不足，可先加籌碼');
            me.bets.follow[target.id]=(me.bets.follow[target.id]||0)+amt;
          } else {
            if(!['main','pair','plus13','minus13','p213'].includes(zone)) return err('下注區錯誤');
            if(zone==='main' && me.bets.main+amt>S.maxBet) return err('超過限紅上限 '+S.maxBet);
            if(betTotal(me)+amt>me.balance) return err('餘額不足，可先加籌碼');
            me.bets[zone]+=amt;
          }
          me.ready=false;
          if(!room.deadline) room.deadline=now()+BET_MS; // 放第一注才倒數
          break; }
        case 'clear': if(room.phase!=='betting') return err('已封盤'); me.bets=emptyBets(); break;
        case 'ready': {
          if(room.phase==='betting'){
            if(me.bets.main>0 && me.bets.main<S.minBet) return err('主注低於限紅下限 '+S.minBet);
            me.ready=true;
          } else if(room.phase==='insurance'){ me.ready=true; }
          break; }
        case 'insurance': {
          if(room.phase!=='insurance') return err('現在不是保險階段');
          if(b.evenMoney){ if(!handVal(me.hands[0].cards).bj) return err('只有 Blackjack 可選 Even Money');
            me.evenMoney=true; me.insurance=0; }
          else if(b.take){ const amt=Math.floor(me.bets.main/2);
            if(me.balance<betTotal(me)+amt) return err('餘額不足買保險');
            me.insurance=amt; me.evenMoney=false; }
          else { me.insurance=0; me.evenMoney=false; }
          me.ready=true; break; }
        case 'play': {
          if(room.phase!=='playing') return err('現在不是行動階段');
          if(currentPlayer(room)!==me) return err('還沒輪到你');
          if(room.paused) return err('教學模式暫停中');
          const e=applyAction(room,me,b.action); if(e) return err(e);
          break; }
        case 'topup': {
          if(room.phase==='playing'||room.phase==='insurance') return err('牌局進行中不可調整籌碼');
          if(!isHost&&!S.allowTopup) return err('房主已關閉隊友自行加碼');
          const amt=Number(b.amount)||0;
          if(b.mode==='add') me.balance+=amt;
          else if(b.mode==='set') me.balance=amt;
          else if(b.mode==='reset') me.balance=10000;
          me.balance=Math.max(betTotal(me), r2(me.balance));
          break; }
        case 'deal': if(!isHost) return err('只有房主可發牌'); startDeal(room); break;
        case 'next': if(!isHost) return err('只有房主可開下一局');
          if(room.phase==='settled'){ syncAI(room); newHand(room); } break;
        case 'pause': if(!isHost) return err('只有房主可暫停');
          room.paused=!!b.paused;
          if(!room.paused && room.phase==='playing') room.turnDeadline=now()+S.actionSec*1000;
          break;
        case 'chat': { const text=String(b.text||'').slice(0,120); if(text)
          room.chat.push({name:me.name,text,at:now()}); break; }
        case 'settings': {
          if(!isHost) return err('只有房主可設定');
          if(['shoe','csm'].includes(b.tableType)) S.tableType=b.tableType;
          if(typeof b.hitSoft17==='boolean') S.hitSoft17=b.hitSoft17;
          if(b.minBet!=null) S.minBet=Math.max(1,Math.min(1000,b.minBet|0));
          if(b.maxBet!=null) S.maxBet=Math.max(S.minBet,Math.min(100000,b.maxBet|0));
          if(b.actionSec!=null) S.actionSec=Math.max(10,Math.min(120,b.actionSec|0));
          if(typeof b.allowTopup==='boolean') S.allowTopup=b.allowTopup;
          if(typeof b.aiFill==='boolean'){ S.aiFill=b.aiFill; if(room.phase==='betting'||room.phase==='settled') syncAI(room); }
          if(['personal','team','survival','conserve','chase','protect'].includes(b.goal)) S.goal=b.goal;
          if(['autonomous','majority','obey'].includes(b.coop)) S.coop=b.coop;
          if(typeof b.teaching==='boolean'){ S.teaching=b.teaching; if(!S.teaching) room.paused=false; }
          break; }
        case 'kick': {
          if(!isHost) return err('只有房主可踢人');
          const target=room.players.find(p=>p.id===b.targetId);
          if(target&&!target.isAI&&target.id!==me.id){
            const wasTurn=currentPlayer(room)===target;
            room.players=room.players.filter(p=>p!==target);
            if(room.phase==='betting'||room.phase==='settled') syncAI(room);
            if(wasTurn&&room.phase==='playing'){ room.turnHand=0; advanceTurn(room); }
          }
          break; }
        case 'transfer': {
          if(!isHost) return err('只有房主可轉房主');
          const target=room.players.find(p=>p.id===b.targetId);
          if(target&&!target.isAI) room.hostId=target.id;
          break; }
        case 'reset': {
          if(!isHost) return err('只有房主可重置');
          room.round=0; room.history=[]; room.shoe=newShoe(); room.paused=false;
          syncAI(room); newHand(room); break; }
        case 'leave': {
          const wasTurn=currentPlayer(room)===me;
          room.players=room.players.filter(p=>p!==me);
          if(isHost){ const next=room.players.find(p=>!p.isAI); if(next) room.hostId=next.id; }
          if(room.phase==='betting'||room.phase==='settled') syncAI(room);
          if(wasTurn&&room.phase==='playing'){ room.turnHand=0; advanceTurn(room); }
          break; }
        default: return err('未知動作');
      }
      tick(room);
      return send(res,200,{state:publicState(room,me)});
    }
    let file=url.pathname==='/'?'index.html':url.pathname.slice(1);
    file=path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full=path.join(__dirname,'public',file);
    if(!full.startsWith(path.join(__dirname,'public'))||!fs.existsSync(full)||fs.statSync(full).isDirectory()){
      res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'}); return res.end('Not Found');
    }
    res.writeHead(200,{'Content-Type':MIME[path.extname(full)]||'application/octet-stream'});
    fs.createReadStream(full).pipe(res);
  }catch(e){ send(res,500,{error:String(e&&e.message||e)}); }
});
server.listen(PORT,()=>console.log('Blackjack server listening on',PORT));
