// 21 點連線同桌版 — Render 免費版獨立伺服器（零外部依賴，Node 內建 http）
// 同步：前端短輪詢（約 700ms）+ POST 動作。伺服器權威發牌結算，莊家暗牌遮罩。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BET_MS = 20000, INS_MS = 15000, SETTLE_MS = 9000, SHUFFLE_MS = 3400, FEED_MS = 2200;
const CUT_AT = 78; // 6 副牌剩約 25% 切牌
const GOALS = ['personal','team','survival','conserve','chase','protect','training','research'];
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
    mood:0, moodLevel:0, streak:0, lastNet:0, decisions:[], resting:false, lockProfit:0, lastBets:null, aiBetAt:0};
}
function emptyBets(){ return {main:0, pair:0, plus13:0, minus13:0, p213:0, follow:{}}; }
function cloneBets(b){ return {main:b.main||0,pair:b.pair||0,plus13:b.plus13||0,minus13:b.minus13||0,
  p213:b.p213||0,follow:{...(b.follow||{})}}; }
const betTotal = p => p.bets.main+p.bets.pair+p.bets.plus13+p.bets.minus13+p.bets.p213
  + Object.values(p.bets.follow||{}).reduce((a,b)=>a+b,0);
const moodLabel = m => m>=1?'上頭':m<=-2?'低潮':m===-1?'懊惱':'冷靜';
const hilo = c => (c.r>=2&&c.r<=6)?1:(c.r===1||c.r>=10)?-1:0;

function aiPlaceBets(room, ai){
  ai.bets = emptyBets(); ai.ready = true; ai.resting = false;
  // 見好就收 / 低潮休息一局（個性化）
  const restP = ai.persona==='xiaolin'&&ai.streak>=3 ? .35
    : ai.persona==='mia'&&ai.mood<=-2 ? .3
    : ai.persona==='azhe'&&ai.streak<=-3 ? .25 : 0;
  if(room.settings.coop!=='obey' && Math.random()<restP){ ai.resting=true; return; }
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
  if((goal==='training'||goal==='research') && coop!=='autonomous') main=Math.min(main,200);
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
  talkBetRitual(room,ai);
}
// 下注儀式感發言＋彼此關係（配合籌碼飛入的短話；不影響注額決策）
function talkBetRitual(room,ai){
  if(ai.resting||ai.bets.main<=0) return;
  const amt=ai.bets.main;
  if(ai.persona==='azhe'&&ai.streak>=1) emitTalk(room,'ritualAzhe',ai,{amt},2,.7,2);
  else if(ai.persona==='datong'&&ai.streak<=-1) emitTalk(room,'ritualDatong',ai,{amt},2,.7,2);
  else if(ai.persona==='mia') emitTalk(room,'ritualMia',ai,{amt},1,.55,2);
  else if(ai.persona==='xiaolin') emitTalk(room,'ritualXiaolin',ai,{amt},1,.45,2);
  // 小琳勸大同收手（大同連輸時）／大同不服小琳
  const datong=byPersona(room,'datong'), xiaolin=byPersona(room,'xiaolin'), mia=byPersona(room,'mia');
  if(ai.persona==='xiaolin'&&datong&&datong.streak<=-2)
    emitTalk(room,'xiaolinCalm',ai,{},2,.75,3);
  if(ai.persona==='datong'&&xiaolin&&ai.streak<=-2)
    emitTalk(room,'datongDefy',ai,{},2,.5,3);
  // Mia 宣稱某座位今天旺（連勝者優先，否則隨機一位）
  if(ai.persona==='mia'&&room.round>=1){
    const hot=room.players.filter(p=>p.id!==ai.id&&p.streak>=2)[0]
      ||room.players.filter(p=>p.id!==ai.id)[Math.floor(Math.random()*Math.max(1,room.players.length-1))];
    if(hot) emitTalk(room,'miaLuckySeat',ai,{name:shortName(hot)},1,hot.streak>=2?.65:.3,3);
  }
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
  let reason='基本策略';
  if(Math.random()<devP){
    const {total}=handVal(hand.cards); const before=act;
    if(act==='S' && total<=18) act='H';
    else if(act==='H' && total>=14) act='S';
    else if(act==='R') act='H';
    if(act!==before) reason = ai.mood<=-1?'情緒（'+moodLabel(ai.mood)+'）'
      : ai.persona==='mia'?'個性（迷信感覺）':ai.persona==='datong'?'個性（追輸）':'個性（氣勢）';
  } else if(coop==='obey') reason='配合團隊目標';
  else if(coop==='majority' && devP>0) reason='多數配合團隊目標';
  return {act, reason};
}
// 行動節奏個性化（只改思考時間，不改 aiDecide 決策邏輯與偏離機率）
function aiDelay(room,p){
  if(!p||!p.isAI) return 800+Math.random()*800;
  switch(p.persona){
    case 'xiaolin': return 520+Math.random()*260;            // 快而穩，波動小
    case 'datong':
      if(p.mood>=1) return 240+Math.random()*260;            // 上頭秒按
      if(p.mood<=-2) return 1750+Math.random()*950;          // 低潮拖延
      return 720+Math.random()*480;
    case 'mia': return 1280+Math.random()*720;               // 停頓看桌、摸籌碼
    case 'azhe':
      if(p.streak>=1) return 380+Math.random()*280;          // 連贏果斷
      if(p.streak<=-2) return 950+Math.random()*550;
      return 680+Math.random()*420;
    default: return 800+Math.random()*500;
  }
}
// 下注節奏個性化：小琳先放、阿哲連贏搶先、大同追輸跳注快、低潮慢、Mia 最後摸尾數
function aiBetDelay(p,idx){
  let base=420+idx*380;
  if(p.persona==='xiaolin') base-=180;
  else if(p.persona==='azhe'&&p.streak>=1) base-=140;
  else if(p.persona==='datong') base+=p.mood>=1||p.streak<=-1?-120:p.mood<=-2?650:120;
  else if(p.persona==='mia') base+=520;
  return Math.max(180,base+Math.random()*260);
}
const committed = p => p.hands.reduce((a,h)=>a+h.bet,0) + p.insurance;

// ---------- 互動感：檯邊話（只氣泡、不進聊天頻道；迷信是性格，不宣稱改變機率） ----------
// 每類至少 6 句輪替、避免連續重複；pri 3=大事件 2=一般反應 1=氛圍（前端依安靜/正常/熱鬧過濾）
const TALK = {
  humanBust:['哎呀，{name}就差一點…','這張來得太不是時候了','{name}別灰心，下一局討回來','啊…爆了，可惜這手','運氣這局站莊家那邊','深呼吸，{name}，穩住'],
  stand16:['停 16…我心跳好快','16 停住，莊家你爆吧','這手停得我手心冒汗','16 啊…全桌一起祈禱','停 16 是勇氣，我佩服','莊家補牌小心點啊'],
  bjCheer:['Blackjack！漂亮！','{name}這手太帥了！','BJ！全桌沾光！','發牌員今天對{name}真好','21 點直接到手，讚！','{name}氣勢起來了！'],
  dealerBust:['莊家爆了！全桌收錢！','爆！這局是我們的！','莊家自爆，太爽了！','哈哈，莊家補過頭了','全桌贏！乾杯！','這張爆得太及時了'],
  sideBrag:['邊注中了！{amt} 入袋！','我說吧，這注有感覺！','邊注開獎，今晚加菜！','中了中了，{amt}！','這手邊注押得漂亮吧','小注怡情，大獎入袋'],
  sideEnvy:['{name}邊注中{amt}，羨慕啊','哇，{name}這注中得漂亮','早知道我也跟{name}押邊注','{amt}！{name}今天手氣好','邊注開在{name}那邊…','這獎金看得我眼紅'],
  mateBustComfort:['{name}沒事，下一局再來','爆了而已，穩住節奏','{name}這手不怪你，牌太狠','休息一下，運氣會回來','別往心裡去，{name}','我們陪你打回來'],
  mateBustTease:['{name}你這是幫莊家清牌啊','哈哈，{name}爆得乾脆','{name}，要牌前先拜一下啦','這手爆得很有{name}風格','{name}你比莊家還敢補','爆牌王今天換{name}當'],
  splitReact:['分牌！兩手一起打','{name}分了，氣勢來了','分開打，莊家小心','雙線進攻，漂亮','分牌這手有膽識','兩手牌，雙倍期待'],
  doubleReact:['加倍！{name}有魄力','加倍了，這張定勝負','{name}推注，帥！','加倍！全桌看這張','這手加倍，我心跳加速','{name}不猶豫，加倍！'],
  insuranceOpinion:['莊家 A…保險我先觀望','買不買保險？我覺得看感覺','保險這東西，我通常不碰','A 在莊家那邊，心裡毛毛的','我猜莊家沒 BJ，不買','保險買個心安也不錯啦'],
  azheFollow:['{name}這注推得好，我跟上節奏','{name}加注了？氣勢不能輸','跟著{name}的節奏走','{name}敢推，我也敢','這注額有氣勢，{name}','{name}出手，我就知道要來了'],
  xiaolinCalm:['大同，先降注，穩住再說','大同，追輸最傷，休息一局吧','大同，注小一點，節奏拉回來','別急大同，慢慢打回來','大同，深呼吸，別跳注','先守住籌碼，大同'],
  miaLuckySeat:['我覺得{name}那個位置今天有感覺','{name}那邊今天好像特別順','我看{name}的座位今天旺旺的','感覺{name}那邊氣場很好','{name}今天坐在好位置上','我有預感，{name}這局不錯'],
  datongDefy:['小琳你不懂，追回來就對了','穩什麼穩，一把就回來了','小琳別勸我，我手感正熱','降注？我偏要加','小琳你太保守啦','這局我一定要討回來'],
  ritualAzhe:['連贏就推，氣勢不能斷','贏了就加，{amt}走起','順風推注，這才是打法','氣勢在我這邊，推！','連勝中，注額跟上','這局繼續滾，{amt}'],
  ritualDatong:['輸的要追回來，{amt}！','跳注！一把討回來','不追怎麼回本，{amt}','這局加倍押，拚了','追輸就是要果斷，{amt}','剛輸的，這局全拿回來'],
  ritualMia:['尾數注，{amt}，感覺對了','88 是我的幸運數字','押{amt}，尾數要漂亮','這個數字我看順眼','{amt}，摸起來手感好','尾數注，穩穩的感覺'],
  ritualXiaolin:['平注{amt}，節奏不亂','一樣{amt}，穩穩打','不追不躁，{amt}','固定注額，心態才穩','{amt}，照計畫走','平注宣言：不被情緒帶走'],
  storyStreakWin:['{name}已經連贏{n}局了，氣勢驚人','{name}連勝{n}局，誰來擋一下','{name}這波連贏太順了','連贏{n}局，{name}今天狀態火熱','{name}的氣勢還在延續','{name}連贏到莊家都怕了'],
  storyStreakLose:['{name}連輸{n}局了，先穩住','{name}這波低潮有點久','{name}別急，運氣會轉的','連輸{n}局，{name}需要一場勝利','{name}先降注喘口氣吧','低潮會過去的，{name}'],
  storyReversal:['上一局{name}被逆轉，太可惜了','{name}上一局差點就贏了','剛才那局逆轉，我還在想','{name}，這局討回上一局的','上一局莊家補得太剛好','{name}被逆轉的氣，這局出'],
  storyTodayBest:['今天{name}贏最多，狀態最好','{name}是今天的大贏家','今天就數{name}最順','{name}今天籌碼堆最高','向今天贏最多的{name}看齊','{name}今天的手氣無人能擋'],
  storyTodayWorst:['今天{name}輸最多，大家陪他打回來','{name}今天比較辛苦，穩住','{name}今天運氣差了點','陪{name}慢慢打回來吧','{name}，今天先守住籌碼','低潮的{name}更需要冷靜'],
  storyCallback:['上一局{event}，這局繼續','剛才{event}，氣氛還在','上一局{name}{event}，印象深刻','{event}之後，這局更刺激了','接著上一局的氣勢打','上一局{event}，這局換我們'],
  // 真人休息一局反應（依說話者個性分開；迷信是性格表現，不宣稱改變機率）
  restAzhe:['轉運一下也好，{name}，看我表演','休息？行，氣勢我先扛著','{name}先喘口氣，這局我來推注','跳過一局換手氣，我懂','好，{name}觀戰，我衝了'],
  restXiaolin:['休息是紀律，{name}做得對','跳過一局，節奏自己掌握','{name}先休息，穩住心態最重要','不打沒把握的局，很好','休息一局，下一局更冷靜'],
  restMia:['{name}休息？感覺這局牌氣不對，躲得好','跳過這局，換個氣場再來','我也覺得這局怪怪的，{name}先休息','休息換運，下一局尾數見','{name}這是避開壞牌的直覺'],
  restDatong:['休息？{name}你也太保守了吧','跳過一局？我就沒在休息的','{name}先看我追回來','休息能追回輸的嗎…我繼續打','好啦{name}休息，我幫你打莊家'],
};
const shortName = p => (p?p.name.replace('（電腦）',''):'隊友');
function ensureTalk(room){
  if(!room.talkLog){ room.talkLog=[]; room.talkSeq=0; room.talkStats={};
    room.talkState={lastIdx:{},cool:{},roundCount:0,round:-1};
    room.story={lastEvent:null,totals:{}}; }
}
function aiPlayers(room){ return room.players.filter(p=>p.isAI); }
function pickAI(room,excludeId,preferPersona){
  const ais=aiPlayers(room).filter(p=>p.id!==excludeId);
  if(!ais.length) return null;
  if(preferPersona){ const pref=ais.filter(p=>p.persona===preferPersona);
    if(pref.length) return pref[Math.floor(Math.random()*pref.length)]; }
  const awake=ais.filter(p=>!p.resting);
  const pool=awake.length?awake:ais;
  return pool[Math.floor(Math.random()*pool.length)];
}
function byPersona(room,persona){ return aiPlayers(room).find(p=>p.persona===persona)||null; }
// emitTalk(room,cat,speaker,vars,pri,chance,coolRounds)
function emitTalk(room,cat,speaker,vars,pri,chance,coolRounds){
  ensureTalk(room);
  if(!speaker||!speaker.isAI||!TALK[cat]) return false;
  if(chance!=null&&Math.random()>=chance) return false;
  const st=room.talkState;
  if(st.round!==room.round){ st.round=room.round; st.roundCount=0; }
  const coolKey=cat+':'+speaker.persona;
  if(coolRounds&&st.cool[coolKey]!=null&&room.round-st.cool[coolKey]<coolRounds) return false;
  if(st.roundCount>=7&&(pri||2)<3) return false; // 每局上限，大事件可突破
  const lines=TALK[cat];
  let idx=Math.floor(Math.random()*lines.length);
  if(lines.length>1&&idx===st.lastIdx[cat]) idx=(idx+1+Math.floor(Math.random()*(lines.length-1)))%lines.length;
  st.lastIdx[cat]=idx; st.cool[coolKey]=room.round; st.roundCount++;
  let text=lines[idx];
  for(const [k,v] of Object.entries(vars||{})) text=text.split('{'+k+'}').join(String(v));
  text=text.replace(/\{[a-z]+\}/g,'隊友');
  room.talkLog.push({id:++room.talkSeq,seatId:speaker.id,persona:speaker.persona,
    name:shortName(speaker),text,cat,pri:pri||2,round:room.round,at:now()});
  if(room.talkLog.length>40) room.talkLog.splice(0,room.talkLog.length-40);
  room.talkStats[cat]=(room.talkStats[cat]||0)+1;
  return true;
}

// ---------- 房間 ----------
function createRoom(hostName){
  const host={id:uid(), token:uid(), name:hostName||'房主', balance:10000, bets:emptyBets(),
    ready:false, isAI:false, lastSeen:now(), hands:[], insurance:0, evenMoney:false, mood:0, moodLevel:0, streak:0, lastNet:0, decisions:[], resting:false, lastBets:null};
  const room={code:roomCode(), hostId:host.id, players:[host], phase:'betting', shoe:newShoe(),
    discard:[], buffer:[], burn:null, cutAnnounced:false, lastHand:false, pendingEvent:null,
    eventSeq:0, event:null, runningCount:0, seen:0, peeked:false,
    round:0, chat:[], history:[], dealer:[], turnSeat:-1, turnHand:0, turnDeadline:null,
    deadline:null, nextAt:null, aiAt:0, paused:false, created:now(), review:null, goalLocked:null, noBetWait:false,
    settings:{tableType:'shoe', hitSoft17:false, minBet:10, maxBet:5000, actionSec:30,
      allowTopup:true, aiFill:true, goal:'team', coop:'majority', teaching:false,
      csmFeed:26, selectiveHypothesis:false}};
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
    if(room.phase==='betting') ai.aiBetAt=now()+aiBetDelay(ai,ais.length);
    room.players.push(ai); ais.push(ai);
  }
  while(ais.length>want){ const ai=ais.pop(); room.players=room.players.filter(p=>p!==ai); }
}
function markSeen(room,c){ if(c&&!c._seen){ c._seen=true; room.runningCount+=hilo(c); room.seen++; } }
function draw(room){
  if(room.shoe.length===0){ // 緊急：回收棄牌+緩衝（正常流程切牌會先觸發洗牌）
    room.shoe=[...room.discard,...room.buffer]; room.discard=[]; room.buffer=[];
    for(let i=room.shoe.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[room.shoe[i],room.shoe[j]]=[room.shoe[j],room.shoe[i]];}
    room.shoe.forEach(c=>delete c._seen);
  }
  const c=room.shoe.pop();
  if(room.settings.tableType==='shoe' && room.shoe.length<=CUT_AT && !room.cutAnnounced){
    room.cutAnnounced=true; room.lastHand=true;
  }
  return c;
}
function collectCards(room){
  for(const p of room.players) for(const h of p.hands) room.discard.push(...h.cards);
  room.discard.push(...room.dealer);
}
function doShuffle(room){
  room.shoe=newShoe(); room.discard=[]; room.buffer=[];
  room.burn=room.shoe.pop(); // 燒牌一張（不揭露）
  room.cutAnnounced=false; room.lastHand=false;
  room.runningCount=0; room.seen=0;
  room.event={id:++room.eventSeq,type:'shuffled',at:now()};
}
function doFeed(room){
  const n=room.discard.length;
  room.buffer.push(...room.discard); room.discard=[];
  // 緩衝：超過 16 張的舊牌才逐漸回到可抽池（洗入鞋中段）
  while(room.buffer.length>16){
    const c=room.buffer.shift(); delete c._seen;
    room.shoe.splice(Math.floor(Math.random()*Math.max(1,room.shoe.length-10)),0,c);
  }
  room.event={id:++room.eventSeq,type:'fed',count:n,at:now()};
}
function newHand(room){
  room.phase='betting'; room.dealer=[]; room.deadline=null; room.turnSeat=-1; room.review=null; room.goalLocked=null; room.peeked=false; room.noBetWait=false;
  // 結算收籌碼後注區清空；電腦依序重新下注（有節奏，不瞬間全出現），真人不自動沿用
  let aiIdx=0;
  for(const p of room.players){
    p.hands=[]; p.insurance=0; p.evenMoney=false; p.decisions=[];
    p.bets=emptyBets(); p.ready=false; p.resting=false; // 休息只限一局，下一局自動恢復可下注
    if(p.isAI){ p.aiBetAt=now()+aiBetDelay(p,aiIdx); aiIdx++; }
  }
  talkStoryOpening(room);
}
// 跨局故事：新局開場自然接話（只挑一則，避免刷屏）
function talkStoryOpening(room){
  ensureTalk(room);
  if(room.round<1) return;
  const story=room.story;
  // 連勝/連敗（真人優先，其次電腦）
  const streaky=[...room.players].filter(p=>Math.abs(p.streak)>=3)
    .sort((a,b)=>(a.isAI?1:0)-(b.isAI?1:0)||Math.abs(b.streak)-Math.abs(a.streak))[0];
  if(streaky){
    const speaker=streaky.isAI?pickAI(room,streaky.id):pickAI(room,null);
    if(speaker&&emitTalk(room,streaky.streak>0?'storyStreakWin':'storyStreakLose',speaker,
      {name:shortName(streaky),n:Math.abs(streaky.streak)},2,.8,2)) return;
  }
  // 上一局關鍵事件接話
  const ev=story.lastEvent;
  if(ev&&ev.round===room.round){
    const subject=room.players.find(p=>p.id===ev.playerId);
    const speaker=pickAI(room,subject&&subject.isAI?subject.id:null,
      ev.type==='reversal'?'xiaolin':ev.type==='dealerBust'?'azhe':null);
    if(speaker){
      const cat=ev.type==='reversal'?'storyReversal':'storyCallback';
      if(emitTalk(room,cat,speaker,{name:ev.name||'隊友',event:ev.label},2,.75,1)) return;
    }
  }
  // 今日輸贏最多者（至少打 3 局、差距明顯時偶爾提）
  if(room.round>=3){
    const entries=Object.entries(story.totals)
      .map(([id,net])=>({p:room.players.find(x=>x.id===id),net})).filter(x=>x.p);
    if(entries.length){
      entries.sort((a,b)=>b.net-a.net);
      const best=entries[0], worst=entries[entries.length-1];
      if(best.net>=600&&Math.random()<.5){
        const sp=best.p.isAI?pickAI(room,best.p.id):pickAI(room,null);
        if(sp&&emitTalk(room,'storyTodayBest',sp,{name:shortName(best.p)},1,1,4)) return;
      }
      if(worst.net<=-600){
        const sp=worst.p.isAI?byPersona(room,'xiaolin')||pickAI(room,worst.p.id):pickAI(room,null,'xiaolin');
        if(sp) emitTalk(room,'storyTodayWorst',sp,{name:shortName(worst.p)},1,.6,4);
      }
    }
  }
}
function startDeal(room){
  if(room.phase!=='betting') return false;
  // 尚未下注的電腦先完成下注決策（休息中的電腦維持休息）
  for(const p of room.players) if(p.isAI&&!p.bets.main&&!p.resting){ p.aiBetAt=0; aiPlaceBets(room,p); }
  const active=room.players.filter(p=>p.bets.main>0);
  if(!active.length){
    // 全桌真人休息且無電腦下注：不發牌、不空轉，等有人下注/取消休息或房主處理
    room.noBetWait=true; room.deadline=null; return false;
  }
  room.noBetWait=false;
  room.goalLocked=room.settings.goal;
  room.deadline=null;
  for(const p of room.players) p.hands = p.bets.main>0
    ? [{cards:[], bet:p.bets.main, doubled:false, split:false, fromAces:false, done:false, result:null, net:0}] : [];
  for(const p of active){ const c=draw(room); p.hands[0].cards.push(c); markSeen(room,c); }
  room.dealer=[draw(room)]; markSeen(room,room.dealer[0]);
  for(const p of active){ const c=draw(room); p.hands[0].cards.push(c); markSeen(room,c); }
  room.dealer.push(draw(room)); // 暗牌（未見）
  const up=room.dealer[0];
  // BJ 歡呼（真人 BJ 全桌反應；電腦 BJ 隊友歡呼）
  if(!handVal(room.dealer).bj){
    const bjP=active.find(p=>handVal(p.hands[0].cards).bj);
    if(bjP){ const sp=bjP.isAI?pickAI(room,bjP.id):pickAI(room,null);
      if(sp) emitTalk(room,'bjCheer',sp,{name:shortName(bjP)},3,.95,0); }
  }
  if(up.r===1){ room.phase='insurance'; room.deadline=now()+INS_MS; aiInsurance(room); }
  else if(val(up)===10 && handVal(room.dealer).bj){ revealAndSettle(room); }
  else { if(val(up)===10) room.peeked=true; beginPlay(room); }
  return true;
}
function aiInsurance(room){
  // 保險抉擇意見（Mia/大同優先發表感覺派意見）
  const opinion=pickAI(room,null,Math.random()<.5?'mia':'datong');
  if(opinion) emitTalk(room,'insuranceOpinion',opinion,{},2,.85,1);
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
  room.peeked=true; // Peek 確認莊家非 BJ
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
    if(h.cards.length===1){ const c=draw(room); h.cards.push(c); markSeen(room,c); if(h.fromAces){ h.done=true; room.turnHand++; continue; } }
    break;
  }
  room.turnDeadline=now()+room.settings.actionSec*1000;
  room.aiAt=now()+aiDelay(room,currentPlayer(room));
}
// ---- 決策 EV（未知池遞迴；分牌為近似）----
function countsOf(cards){ const c=Array(10).fill(0);
  for(const card of cards) c[card.r===1?0:Math.min(card.r,10)-1]++; return c; }
function dealerDistEV(counts, upVal, h17){
  // 未知池比例遞迴（抽牌機率固定為未知池組成，近精確且快速）
  const N=counts.reduce((a,b)=>a+b,0)||1;
  const probs=counts.map(c=>c/N);
  const memo={};
  function rec(tot,soft,cards){
    const key=tot+'|'+(soft?1:0)+'|'+cards;
    if(memo[key]) return memo[key];
    const out={}; const add=(k,v)=>out[k]=(out[k]||0)+v;
    if(cards===2&&tot===21){add('bj',1);memo[key]=out;return out;}
    if(tot>21){add('bust',1);memo[key]=out;return out;}
    if(tot>=17&&!(tot===17&&soft&&h17)){add(tot,1);memo[key]=out;return out;}
    for(let i=0;i<10;i++){ if(!probs[i])continue;
      const v=i===0?11:i+1; let nt=tot+v, ns=soft||i===0;
      if(nt>21&&ns){nt-=10;ns=false;}
      const sub=rec(nt,ns,cards+1); for(const k in sub)add(k,probs[i]*sub[k]); }
    memo[key]=out; return out;
  }
  return rec(upVal,upVal===11,1);
}
function standEVOf(dist,myTotal,myBj){ let ev=0;
  for(const k in dist){ const p=dist[k];
    if(myBj) ev+=p*(k==='bj'?0:1.5);
    else if(k==='bj') ev-=p; else if(k==='bust') ev+=p;
    else ev+=p*(myTotal>+k?1:myTotal<+k?-1:0); }
  return ev; }
function decisionEVs(room,cards){
  const up=room.dealer[0], upVal=val(up), h17=room.settings.hitSoft17;
  let counts=countsOf(room.shoe);
  if(room.dealer.length>=2){ const hc=countsOf([room.dealer[1]]); counts=counts.map((v,i)=>v+hc[i]); }
  if(room.peeked){ // 條件化：暗牌不是補成 BJ 的牌
    const need=upVal===11?9:0; if(counts[need]>0)counts[need]--;
  }
  const dist=dealerDistEV(counts,upVal,h17);
  const hv=handVal(cards);
  const distAfter=i=>{const nc=counts.slice();nc[i]--;return dealerDistEV(nc,upVal,h17);};
  const probs=counts.map(c=>c/(counts.reduce((a,b)=>a+b,0)||1));
  const hitMemo={};
  function hitEV(cnts,tot,soft){
    const key=tot+'|'+(soft?1:0);
    if(hitMemo[key]!=null) return hitMemo[key];
    let ev=0;
    for(let i=0;i<10;i++){ if(!probs[i])continue;
      const v=i===0?11:i+1; let nt=tot+v,ns=soft||i===0;
      if(nt>21&&ns){nt-=10;ns=false;}
      if(nt>21)ev-=probs[i];
      else ev+=probs[i]*Math.max(standEVOf(dist,nt,false), nt===21?-9:hitEV(cnts,nt,ns)); }
    hitMemo[key]=ev; return ev;
  }
  const evs={S:standEVOf(dist,hv.total,hv.bj), H:hv.bj?-9:hitEV(counts,hv.total,hv.soft), R:-0.5};
  if(cards.length===2){ const n=counts.reduce((a,b)=>a+b,0); let e=0;
    for(let i=0;i<10;i++){ if(!counts[i])continue; const pr=counts[i]/n;
      const v=i===0?11:i+1; let nt=hv.total+v,ns=hv.soft||i===0;
      if(nt>21&&ns){nt-=10;ns=false;}
      e+=pr*(nt>21?-2:2*standEVOf(distAfter(i),nt,false)); }
    evs.D=e;
    if(isPairCards(cards)){ // 分牌近似：兩手各一張起手、之後最佳行動（獨立近似）
      const pv=val(cards[0]); const n2=counts.reduce((a,b)=>a+b,0); let pe=0;
      for(let i=0;i<10;i++){ if(!counts[i])continue; const pr=counts[i]/n2;
        const v=i===0?11:i+1; let nt=pv+v,ns=pv===11||i===0;
        if(nt>21&&ns){nt-=10;ns=false;}
        const nc=counts.slice();nc[i]--;
        pe+=pr*(pv===11?standEVOf(dealerDistEV(nc,upVal,h17),nt,false)
          :Math.max(standEVOf(dealerDistEV(nc,upVal,h17),nt,false),hitEV(nc,nt,ns))); }
      evs.P=2*pe;
    }
  }
  return evs;
}
function applyAction(room, p, act, reason){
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
  let evs={}; try{ evs=decisionEVs(room,h.cards); }catch(e){}
  const legal=['H','S',canD?'D':null,canP?'P':null,canR?'R':null].filter(Boolean);
  const bestEV=Math.max(...legal.map(k=>evs[k]!=null?evs[k]:-9));
  const chosenEV=evs[code]!=null?evs[code]:null;
  p.decisions.push({cards:h.cards.map(c=>({r:c.r,s:c.s})), up:{r:up.r,s:up.s}, action:code, basic,
    deviated:code!==basic, bet:h.bet, evChosen:chosenEV==null?null:r2(chosenEV*1000)/1000,
    evBest:r2(bestEV*1000)/1000, evLoss:chosenEV==null?null:r2(Math.max(0,bestEV-chosenEV)*1000)/1000,
    reason:reason||(p.isAI?'基本策略':'玩家選擇')});
  if(code==='H'){ const c=draw(room); h.cards.push(c); markSeen(room,c); }
  else if(code==='S'){ h.done=true; }
  else if(code==='D'){ h.bet*=2; h.doubled=true; const c=draw(room); h.cards.push(c); markSeen(room,c); h.done=true; }
  else if(code==='R'){ h.surrendered=true; h.done=true; }
  else if(code==='P'){
    const aces=h.cards[0].r===1;
    const nh={cards:[h.cards.pop()], bet:h.bet, doubled:false, split:true, fromAces:aces, done:false, result:null, net:0};
    h.split=true; h.fromAces=aces;
    p.hands.splice(room.turnHand+1,0,nh);
    const c=draw(room); h.cards.push(c); markSeen(room,c);
    if(aces){ h.done=true; }
  }
  if(handFinished(h)) h.done=true;
  talkActionReact(room,p,code,h);
  if(h.done){ room.turnHand++; advanceTurn(room); }
  else { room.turnDeadline=now()+room.settings.actionSec*1000; room.aiAt=now()+aiDelay(room,p); }
  return null;
}
// 行動事件反應（真人爆牌惋惜、停16緊張、分牌/加倍、隊友爆牌安慰或吐槽依個性）
function talkActionReact(room,p,code,h){
  const v=handVal(h.cards);
  if(v.bust&&(code==='H'||code==='D')){
    if(!p.isAI){ const sp=pickAI(room,null,'xiaolin');
      if(sp) emitTalk(room,'humanBust',sp,{name:shortName(p)},3,.92,0); }
    else { const sp=pickAI(room,p.id);
      if(sp){ const tease=(sp.persona==='azhe'||sp.persona==='datong');
        emitTalk(room,tease?'mateBustTease':'mateBustComfort',sp,{name:shortName(p)},2,.85,0); } }
    return;
  }
  if(code==='S'&&v.total===16&&!v.soft){
    const sp=p.isAI?pickAI(room,p.id):pickAI(room,null,'mia');
    if(sp) emitTalk(room,'stand16',sp,{name:shortName(p)},2,.85,1);
  } else if(code==='P'){
    const sp=p.isAI?pickAI(room,p.id):pickAI(room,null,'azhe');
    if(sp) emitTalk(room,'splitReact',sp,{name:shortName(p)},2,.85,1);
  } else if(code==='D'){
    const sp=p.isAI?pickAI(room,p.id):pickAI(room,null,'azhe');
    if(sp) emitTalk(room,'doubleReact',sp,{name:shortName(p)},2,.8,1);
  }
}
function dealerPlay(room){
  room.phase='dealer'; room.turnSeat=-1; room.turnDeadline=null;
  const anyAlive=room.players.some(p=>p.hands.some(h=>!handVal(h.cards).bust&&!h.surrendered));
  if(anyAlive){
    while(true){
      const v=handVal(room.dealer);
      if(v.total<17 || (v.total===17&&v.soft&&room.settings.hitSoft17)){ const c=draw(room); room.dealer.push(c); markSeen(room,c); }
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
  room.dealer.forEach(c=>markSeen(room,c));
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
    const expected=r2(p.decisions.reduce((a,d)=>a+(d.evChosen!=null?d.evChosen*d.bet:0),0));
    p._expected=expected;
    p.balance=r2(p.balance+net); p.lastNet=net;
    if(p.hands.length){
      if(net>0){ p.streak=p.streak>0?p.streak+1:1; } else if(net<0){ p.streak=p.streak<0?p.streak-1:-1; }
      p.mood=p.streak>=2?2:p.streak===1?1:p.streak<=-3?-2:p.streak<=-1?-1:0;
      p.moodLevel=Math.abs(p.mood);
    }
    review.teamNet=r2(review.teamNet+net);
    review.players.push({id:p.id,name:p.name,isAI:p.isAI,net,balance:p.balance,
      expected:p._expected||0, luck:r2(net-(p._expected||0)),
      moodLabel:moodLabel(p.mood), resting:!!p.resting,
      hands:p.hands.map(h=>({cards:h.cards,total:handVal(h.cards).total,bet:h.bet,result:h.result,net:h.net})),
      rows, decisions:p.decisions});
  }
  room.round++; room.review=review;
  talkSettleReact(room,review,dv);
  collectCards(room);
  // 下一局前事件：牌靴切牌洗牌 / CSM 餵機
  if(room.settings.tableType==='shoe' && (room.cutAnnounced||room.shoe.length<=CUT_AT))
    room.pendingEvent='shuffle';
  else if(room.settings.tableType==='csm'){
    const th=room.settings.csmFeed;
    if(th===0 ? room.discard.length>0 : room.discard.length>=th) room.pendingEvent='feed';
  }
  room.history.push({round:room.round, teamNet:review.teamNet, dealerTotal:dv.total});
  if(room.history.length>100) room.history.shift();
  for(const p of room.players) if(betTotal(p)>0) p.lastBets=cloneBets(p.bets);
  room.phase='settled'; room.nextAt=now()+SETTLE_MS; room.deadline=null;
}
// 結算反應＋跨局故事記憶更新（存房間狀態）
function talkSettleReact(room,review,dv){
  ensureTalk(room);
  const story=room.story;
  for(const rp of review.players) story.totals[rp.id]=(story.totals[rp.id]||0)+rp.net;
  // 莊家爆牌全桌反應（兩位不同個性接力，佇列依序顯示）
  if(dv.bust){
    const ais=aiPlayers(room).filter(p=>p.hands.length);
    const first=ais[Math.floor(Math.random()*Math.max(1,ais.length))];
    if(first) emitTalk(room,'dealerBust',first,{},3,.97,0);
    const second=pickAI(room,first?first.id:null);
    if(second) emitTalk(room,'dealerBust',second,{},3,.8,0);
  }
  // 邊注中獎：本人炫耀／隊友羨慕（只挑最大一注）
  let bestSide=null;
  for(const rp of review.players) for(const row of rp.rows||[]){
    if(['pair','plus13','minus13','p213'].includes(row.zone)&&row.profit>0
      &&(!bestSide||row.profit>bestSide.row.profit)) bestSide={rp,row};
  }
  if(bestSide&&bestSide.row.profit>=100){
    const winner=room.players.find(p=>p.id===bestSide.rp.id);
    const big=bestSide.row.mult>=5||bestSide.row.profit>=500;
    if(winner&&winner.isAI) emitTalk(room,'sideBrag',winner,{amt:Math.round(bestSide.row.profit)},big?3:2,.9,0);
    else if(winner){ const sp=pickAI(room,null,'mia');
      if(sp) emitTalk(room,'sideEnvy',sp,{name:shortName(winner),amt:Math.round(bestSide.row.profit)},big?3:2,.9,0); }
  }
  // 上一局關鍵事件（下一局接話用）
  let ev=null;
  for(const rp of review.players){
    const rev=rp.hands.find(h=>h.total>=19&&h.net<0&&(dv.total>=20||dv.bj));
    if(rev){ ev={type:'reversal',name:shortName(room.players.find(p=>p.id===rp.id)),
      playerId:rp.id,label:'被莊家逆轉'}; break; }
  }
  if(!ev&&dv.bust) ev={type:'dealerBust',name:'莊家',playerId:null,label:'爆牌'};
  if(!ev){ const bj=review.players.find(rp=>rp.hands.some(h=>h.result==='Blackjack'));
    if(bj) ev={type:'bj',name:shortName(room.players.find(p=>p.id===bj.id)),
      playerId:bj.id,label:'拿到 Blackjack'}; }
  if(!ev&&bestSide&&bestSide.row.mult>=11)
    ev={type:'sideBig',name:shortName(room.players.find(p=>p.id===bestSide.rp.id)),
      playerId:bestSide.rp.id,label:'邊注中大獎'};
  if(ev){ ev.round=room.round; story.lastEvent=ev; }
}
function tick(room){
  if(room.paused) return;
  const t=now();
  if(room.phase==='betting'){
    for(const p of room.players)
      if(p.isAI&&p.aiBetAt&&t>=p.aiBetAt){ p.aiBetAt=0; aiPlaceBets(room,p); }
    const humans=room.players.filter(p=>!p.isAI);
    const someoneBet=room.players.some(p=>p.bets.main>0);
    const aiPending=room.players.some(p=>p.isAI&&p.aiBetAt);
    // 休息者 ready=true 視為已準備，不阻塞提前發牌；全桌無注時不空轉
    if(humans.length && humans.every(p=>p.ready) && (someoneBet||aiPending||!room.noBetWait)) startDeal(room);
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
        const dec=p.isAI?aiDecide(room,p,h)
          :{act:basicAction(h.cards,room.dealer[0],h.cards.length===2&&p.balance>=committed(p)+h.bet,
              isPairCards(h.cards)&&p.hands.length<4&&p.balance>=committed(p)+h.bet,
              h.cards.length===2&&p.hands.length===1,room.settings.hitSoft17),reason:'斷線暫代基本策略'};
        applyAction(room,p,{H:'hit',S:'stand',D:'double',P:'split',R:'surrender'}[dec.act],dec.reason);
      }
    } else if(room.turnDeadline && t>=room.turnDeadline){
      applyAction(room,p,'stand'); // 逾時自動停牌
    }
  } else if(room.phase==='settled' && room.nextAt && t>=room.nextAt){
    advanceAfterSettle(room);
  } else if((room.phase==='shuffling'||room.phase==='feeding') && room.nextAt && t>=room.nextAt){
    finishEvent(room);
  }
}
function advanceAfterSettle(room){
  if(room.pendingEvent==='shuffle'){ room.phase='shuffling'; room.nextAt=now()+SHUFFLE_MS; }
  else if(room.pendingEvent==='feed'){ room.phase='feeding'; room.nextAt=now()+FEED_MS; }
  else { syncAI(room); newHand(room); }
}
function finishEvent(room){
  if(room.phase==='shuffling') doShuffle(room);
  else if(room.phase==='feeding') doFeed(room);
  room.pendingEvent=null; room.nextAt=null;
  syncAI(room); newHand(room);
}
setInterval(()=>{ for(const room of rooms.values()){ try{tick(room);}catch(e){} }
  // 清理 6 小時無活動房間
  const t=now(); for(const [code,room] of rooms) if(t-room.created>6*3600*1000 &&
    room.players.every(p=>p.isAI||t-p.lastSeen>3600*1000)) rooms.delete(code);
},200);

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
    deadline:room.deadline, turnDeadline:room.turnDeadline, serverNow:t, noBetWait:!!room.noBetWait,
    turnSeat:room.turnSeat, turnHand:room.turnHand,
    dealer:room.dealer.map((c,i)=> (i===1&&hideHole)?null:c),
    dealerTotal:hideHole?val(room.dealer[0]):(room.dealer.length?handVal(room.dealer).total:null),
    unknownCounts:unknownCounts(room), shoeLeft:room.shoe.length,
    unknownRankCounts:(()=>{const c=Array(13).fill(0);for(const card of room.shoe)c[card.r-1]++;
      if((room.phase==='insurance'||room.phase==='playing')&&room.dealer.length>=2)c[room.dealer[1].r-1]++;return c;})(),
    cutAt:CUT_AT, cutAnnounced:room.cutAnnounced, lastHand:room.lastHand,
    discardCount:room.discard.length, discardCounts:countsOf(room.discard),
    bufferCount:room.buffer.length, burnCount:room.burn?1:0,
    runningCount:room.runningCount, seen:room.seen, peeked:room.peeked,
    pendingEvent:room.pendingEvent, event:room.event, nextAt:room.nextAt,
    players:room.players.map(p=>({id:p.id,name:p.name,isAI:p.isAI,persona:p.persona||null,tag:p.tag||null,
      balance:p.balance,bets:p.bets,lastBets:p.lastBets||null,ready:p.ready,insurance:p.insurance,evenMoney:p.evenMoney,
      mood:p.mood,moodLevel:p.moodLevel||0,streak:p.streak,moodLabel:moodLabel(p.mood),lastNet:p.lastNet,resting:!!p.resting,
      online:p.isAI||(t-p.lastSeen<6000),isHost:p.id===room.hostId,
      hands:p.hands.map(h=>({cards:h.cards,total:handVal(h.cards).total,soft:handVal(h.cards).soft,
        bet:h.bet,doubled:!!h.doubled,split:!!h.split,done:!!h.done,result:h.result,net:h.net,
        bj:handVal(h.cards).bj,bust:handVal(h.cards).bust}))})),
    meId:me?me.id:null,
    review:room.phase==='settled'?room.review:null,
    history:room.history.slice(-30),
    chat:room.chat.slice(-50),
    talk:(ensureTalk(room),room.talkLog.slice(-20)),
    talkStats:room.talkStats,
    story:{lastEvent:room.story.lastEvent,totals:room.story.totals},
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
        ready:false,isAI:false,lastSeen:now(),hands:[],insurance:0,evenMoney:false,mood:0,moodLevel:0,streak:0,lastNet:0,decisions:[],resting:false};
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
          if(me.resting) return err('休息中，先取消休息再下注');
          const zone=b.zone, amt=Math.floor(Number(b.amount)||0);
          if(amt<=0) return err('金額錯誤');
          if(zone==='follow'){
            const target=room.players.find(p=>p.id===b.targetId);
            if(!target||target===me) return err('押隊友對象錯誤');
            if(target.resting) return err('對方本局休息，無法押他');
            if(betTotal(me)+amt>me.balance) return err('餘額不足，可先加籌碼');
            me.bets.follow[target.id]=(me.bets.follow[target.id]||0)+amt;
          } else {
            if(!['main','pair','plus13','minus13','p213'].includes(zone)) return err('下注區錯誤');
            if(zone==='main' && me.bets.main+amt>S.maxBet) return err('超過限紅上限 '+S.maxBet);
            if(betTotal(me)+amt>me.balance) return err('餘額不足，可先加籌碼');
            me.bets[zone]+=amt;
            // 阿哲偶爾跟真人注額節奏發言（真人推大注時）
            if(zone==='main'&&me.bets.main>=300){ const azhe=byPersona(room,'azhe');
              if(azhe) emitTalk(room,'azheFollow',azhe,{name:shortName(me)},1,.55,2); }
          }
          me.ready=false; room.noBetWait=false;
          if(!room.deadline) room.deadline=now()+BET_MS; // 放第一注才倒數
          break; }
        case 'repeat': {
          if(room.phase!=='betting') return err('已封盤');
          if(me.resting) return err('休息中，先取消休息再下注');
          const lb=me.lastBets;
          if(!lb||!(lb.main>0)) return err('上一局沒有下注可重複');
          // 複製上一局全部注額；餘額不足時等比縮減（向下取整到 10），押隊友對象不存在則略過該部分
          const follow={}; let followTotal=0;
          for(const [tid,amt] of Object.entries(lb.follow||{})){
            if(room.players.some(x=>x.id===tid&&x!==me)){ follow[tid]=amt; followTotal+=amt; } }
          const want=lb.main+lb.pair+lb.plus13+lb.minus13+lb.p213+followTotal;
          if(me.balance<S.minBet) return err('餘額不足，請先加籌碼');
          const scale=Math.min(1,me.balance/want);
          const sc=v=>Math.floor(v*scale/10)*10;
          me.bets={main:Math.max(S.minBet,Math.min(S.maxBet,sc(lb.main))),
            pair:sc(lb.pair),plus13:sc(lb.plus13),minus13:sc(lb.minus13),p213:sc(lb.p213),follow:{}};
          for(const [tid,amt] of Object.entries(follow)) if(sc(amt)>0) me.bets.follow[tid]=sc(amt);
          while(betTotal(me)>me.balance&&me.bets.main>S.minBet) me.bets.main-=10;
          me.ready=false; room.noBetWait=false;
          if(!room.deadline) room.deadline=now()+BET_MS;
          break; }
        case 'clear': if(room.phase!=='betting') return err('已封盤'); me.bets=emptyBets(); break;
        case 'clearZone': {
          if(room.phase!=='betting') return err('已封盤');
          if(b.zone==='follow'){ if(b.targetId) delete me.bets.follow[b.targetId]; }
          else if(['main','pair','plus13','minus13','p213'].includes(b.zone)) me.bets[b.zone]=0;
          else return err('下注區錯誤');
          break; }
        case 'rest': {
          // 本人休息一局：退回全部已下注（主注/邊注/押隊友；注額未扣餘額，清空即退回），
          // 本局不發牌；休息者視為已準備。發牌前可取消回到下注。
          if(room.phase!=='betting') return err('已發牌，休息請等下一局下注階段');
          if(b.resting===false){
            me.resting=false; me.ready=false; room.noBetWait=false;
          } else if(!me.resting){
            me.bets=emptyBets(); me.resting=true; me.ready=true;
            // 隊友檯邊話反應（依個性；每局第一位休息者必有反應，之後機率降低，不刷聊天）
            const firstRest=room._restTalkRound!==room.round;
            room._restTalkRound=room.round;
            const sp=pickAI(room,null);
            if(sp) emitTalk(room,'rest'+sp.persona[0].toUpperCase()+sp.persona.slice(1),
              sp,{name:shortName(me)},2,firstRest?1:.35,1);
          }
          break; }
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
        case 'deal': if(!isHost) return err('只有房主可發牌');
          if(!startDeal(room)) return err('全桌休息且無人下注，等有人下注或取消休息再發牌'); break;
        case 'next': if(!isHost) return err('只有房主可開下一局');
          if(room.phase==='settled') advanceAfterSettle(room); break;
        case 'skipEvent': // 任一玩家點按跳過洗牌/餵機動畫
          if(room.phase==='shuffling'||room.phase==='feeding') finishEvent(room);
          break;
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
          if(GOALS.includes(b.goal)) S.goal=b.goal;
          if([0,26,52].includes(b.csmFeed)) S.csmFeed=b.csmFeed;
          if(typeof b.selectiveHypothesis==='boolean') S.selectiveHypothesis=b.selectiveHypothesis;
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
          room.discard=[]; room.buffer=[]; room.burn=null; room.cutAnnounced=false;
          room.lastHand=false; room.pendingEvent=null; room.runningCount=0; room.seen=0;
          room.talkLog=null; ensureTalk(room); // 互動故事記憶一併重置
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
