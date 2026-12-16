#!/usr/bin/env node

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOM_LEN = 4;
function readGame() {
  return fs.readFileSync(path.join(__dirname, 'game.html'), 'utf8');
}
function loadRules(html) {
  const match = html.match(/<script type="application\/json" id="gameData">([\s\S]*?)<\/script>/);
  if (!match) throw new Error('无法读取游戏配置');
  return JSON.parse(match[1]);
}
// 自检和静态资源服务共用同一份音乐清单。
const musicFiles = new Map(
  Object.entries({
    'audio/menu.mp3': 'ed2f3d6ff1460d787adc12d4a07bedc02200cdc28fef0fa507e55c2c9264adf2',
    'audio/battle.mp3': '6c1c9c2bf2b9af3ca5b02127866e29b4bc14108dbcd1b58db0ff2da28bb7b4c7',
    'audio/story.mp3': '95f681abdff59d79ec30c3424b2f9d0567f98326a8197aaa6537ffdce7f99306',
    'audio/boss.mp3': '808f03dbc6ccf82809bf1425537d3a9430f838990e5084a093e0760b2bdceba2',
    'audio/final.mp3': '555d087fa4366de93740139f90d53a554c61c85d4301269b4c59ccdf3d36cbae'
  })
);
const checking = process.argv[2] === '--check';
const page = readGame();
const rules = loadRules(page);
const artwork = new Set(
  Array.from(page.matchAll(/url\(\.\/(art\/[a-z0-9-]+-[a-f0-9]{16}\.webp)\)/g), (m) => m[1])
);
const cardCosts = new Map(rules.CARD_POOL.map((c) => [c.id, c.cost]));
function validDeck(deck, stars) {
  if (!Array.isArray(deck) || deck.length < 1 || deck.length > rules.DECK_SIZE) return false;
  const counts = new Map();
  let cost = 0;
  for (const id of deck) {
    if (!cardCosts.has(id)) return false;
    const rank = stars?.[id];
    if (!Number.isInteger(rank) || rank < 0 || rank > 3) return false;
    const n = (counts.get(id) || 0) + 1;
    if (n > rules.MAX_SAME_CARD) return false;
    counts.set(id, n);
    cost += cardCosts.get(id);
  }
  return cost <= rules.MAX_COST;
}
if (checking) {
  const { Script } = require('node:vm');
  const assert = require('node:assert/strict');
  const pkg = require('./package.json');
  assert.equal(pkg.main, path.basename(__filename));
  const lock = require('./package-lock.json');
  const root = lock.packages[''];
  assert.equal(pkg.name, lock.name);
  assert.equal(pkg.version, lock.version);
  for (const key of ['name', 'version', 'dependencies', 'engines']) assert.deepEqual(pkg[key], root[key]);
  assert.equal(pkg.dependencies.ws, lock.packages['node_modules/ws'].version);
  const html = page;
  // 保留 3.6.1 的完整原始配置，包括旧篇档案、敌阵、卡牌、奖励和大本营。
  const baseline = html.match(/<script type="application\/json" id="gameData">([\s\S]*?)<\/script>/)[1];
  assert.equal(
    crypto.createHash('sha256').update(baseline).digest('hex'),
    'e2d0b41454c5f2308d5f62c11688a4851938017028c7cf55b3a740efa027ef00',
    'gameData 与 3.6.1 完整版不同，请核对原始配置'
  );
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  assert.ok(scripts.length, '缺少游戏脚本');
  for (const code of scripts) new Script(code);
  const tracks = Array.from(html.matchAll(/<audio\b[^>]*?\ssrc="\.\/(audio\/[^"]+)"/g), (m) => m[1]);
  assert.deepEqual(tracks.sort(), [...musicFiles.keys()].sort(), '音乐清单与播放器不一致');
  for (const [file, expected] of musicFiles) {
    const data = fs.readFileSync(path.join(__dirname, file));
    assert.equal(crypto.createHash('sha256').update(data).digest('hex'), expected, file + ' 数据不完整');
  }
  assert.ok(
    html.includes('name="application-version" content="' + pkg.version + '"'),
    '游戏页面与服务版本不一致'
  );
  const cards = rules.CARD_POOL;
  assert.equal(cards.length, 53, '卡牌数量异常');
  assert.equal(cardCosts.size, 53, '卡牌编号重复');
  assert.equal(new Set(cards.map((c) => c.name)).size, 53, '卡牌重名');
  const intro = rules.CARD_INTRO;
  assert.deepEqual(Object.keys(intro).sort(), [...cardCosts.keys()].sort(), '卡牌介绍与卡牌编号不匹配');
  assert.equal(new Set(Object.values(intro)).size, cards.length, '卡牌介绍重复');
  for (const { id, name, atk, hp, cost } of cards) {
    assert.match(id, /^c\d{2}$/);
    assert.equal(Array.from(name).length, 3, '卡名应为三个字');
    assert.ok([atk, hp, cost].every(Number.isInteger) && atk >= 0 && hp > 0 && cost > 0);
    assert.match(intro[id], /^[^。！？\n]+。$/u, name + '需要一句完整介绍');
  }
  const definitions = Array.from(html.matchAll(/(S\d+):\s*\{\s*name:/g), (m) => m[1]);
  const skills = new Set(definitions);
  assert.equal(definitions.length, skills.size, '技能编号重复');
  assert.equal(skills.size, 45, '技能数量异常');
  const recipes = new Map(
    Array.from(html.matchAll(/^\s*(c\d+):\s*'([0-9a-f]{6} [^']+)'/gm), (m) => [m[1], m[2]])
  );
  assert.equal(recipes.size, cards.length, '特效数量不匹配');
  for (const { id, skills: abilities } of cards) {
    const recipe = recipes.get(id);
    assert.ok(recipe, id + ' 缺少普攻特效');
    const expected = abilities.map((a) => a.s).sort();
    for (const sid of expected) assert.ok(skills.has(sid), '未定义技能 ' + sid);
    assert.deepEqual(
      [...recipe.matchAll(/(S\d+):/g)].map((m) => m[1]).sort(),
      expected,
      id + ' 技能特效不匹配'
    );
  }
  const bank = html.match(/const SKILL_AUDIO = \{([\s\S]*?)\};/)?.[1] || '';
  const soundIds = Array.from(bank.matchAll(/(S\d+):\s*\[/g), (m) => m[1]);
  assert.equal(soundIds.length, skills.size, '技能音效数量异常');
  assert.equal(html.match(/const NET_ROOM_LEN\s*=\s*(\d+)/)?.[1], String(ROOM_LEN), '房号长度不一致');
  assert.deepEqual(new Set(soundIds), skills, '技能音效不完整');
  assert.equal(artwork.size, 76, '美术素材数量异常');
  const portraits = html.slice(html.indexOf('const livingArt'), html.indexOf('function renderMenuCards()'));
  const motionIds = Array.from(portraits.matchAll(/case '(c\d\d)':/g), (m) => m[1]);
  assert.deepEqual(motionIds.sort(), cards.map((c) => c.id).sort(), '动态立绘缺失或重复');
  assert.ok(html.includes('function labSeries(') && html.includes('id="labRun"'), '平衡测试入口或模拟程序缺失');
  const digests = new Set();
  for (const rel of artwork) {
    const raw = fs.readFileSync(path.join(__dirname, rel));
    assert.equal(raw.toString('ascii', 8, 12), 'WEBP', rel);
    assert.equal(raw.readUInt32LE(4) + 8, raw.length, rel);
    const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    assert.ok(rel.endsWith('-' + digest + '.webp'), rel + ' 数据不完整');
    assert.ok(!digests.has(digest), '插画重复 ' + rel);
    digests.add(digest);
  }
  const plates = new Map(
    Array.from(html.matchAll(/\.plate-(c\d+)\{[^}]*?background-image:url\(\.\/(art\/[^)]+)\)\}/g), (m) => [
      m[1],
      m[2]
    ])
  );
  assert.equal(plates.size, cards.length, '立绘数量异常');
  for (const c of cards) {
    const file = plates.get(c.id);
    assert.ok(artwork.has(file) && file.startsWith('art/' + c.id + '-'), c.name + '立绘缺失');
  }
  assert.ok(html.includes('<title>' + pkg.description + '</title>'), '游戏名称不一致');
  const tiers = rules.tierGroups;
  const ids = new Set(cards.map((c) => Number(c.id.slice(1))));
  const testId = cards[0].id;
  assert.ok(validDeck([testId], { [testId]: 0 }));
  assert.ok(!validDeck([testId], { [testId]: -1 }));
  assert.ok(!validDeck(Array(rules.MAX_SAME_CARD + 1).fill(testId), { [testId]: 3 }));
  assert.ok(!validDeck(['c00'], { c00: 3 }));
  assert.equal(rules.WILD_RATE / rules.qualityNames.length, 0.125);
  assert.deepEqual([rules.SHARD_MIN, rules.SHARD_MAX, rules.OVERFLOW_RATE, rules.BUNDLE_SIZE], [5, 10, 5, 11]);
  assert.deepEqual(rules.gifts3, [53, 1, 58, 42]);
  assert.deepEqual(
    rules.gifts3.map((id) => cards.find((card) => Number(card.id.slice(1)) === id)?.name),
    ['小步兵', '神箭手', '岩石怪', '急救医']
  );
  assert.ok(
    rules.gifts3.every((n) => tiers[0].includes(n)),
    '初始卡牌应为普通品质'
  );
  assert.deepEqual(
    tiers.map((group) => group.length),
    [18, 15, 12, 8]
  );
  assert.deepEqual(new Set(tiers.flat()), ids, '品质与卡牌不匹配');
  assert.deepEqual(rules.qualityNames, ['普通', '稀有', '史诗', '传说']);
  const { chapters } = rules;
  const heroes = ['徐慎军', '超哥', '丏'];
  const seen = new Set(),
    sets = new Set(),
    cast = new Set();
  assert.equal(chapters.length, 20);
  assert.equal(new Set(chapters.map((c) => c.title)).size, chapters.length);
  for (const { title, intro, ending, midpoint, epilogue, army, hint, roster, stages } of chapters) {
    assert.ok(title && intro && ending && midpoint && epilogue && army && hint, '章节内容不完整');
    assert.ok(roster.length === 6 && roster.every((id) => ids.has(id)), title + '敌阵异常');
    assert.equal(stages.length, 10);
    assert.ok(stages.at(-1).layout.includes('5'));
    for (const { title: name, before, after, dialogue, front, layout } of stages) {
      assert.match(layout, /^[0-5]{2,14}$/);
      sets.add(
        [...layout]
          .map((n) => roster[n])
          .sort()
          .join(',')
      );
      assert.ok(name && before && after && front && dialogue.length >= 2, title + '剧情或战况不完整');
      seen.add(before);
      const speakers = new Set();
      for (const [who, line] of dialogue) {
        assert.ok(who && line && line.trim(), name + '缺少对白');
        speakers.add(who);
        cast.add(who);
      }
      assert.ok(speakers.size >= 2 && heroes.some((h) => speakers.has(h)), name + '缺少主角对话');
    }
  }
  const scenes = chapters.flatMap((c) => c.stages);
  const leads = new Set();
  scenes.forEach(({ lead }, index) => {
    if (!lead) return;
    const [ch, stage] = lead.end.split('-').map(Number);
    const target = (ch - 1) * 10 + stage - 1;
    assert.ok(lead.title && lead.question && lead.answer && !leads.has(lead.title), '调查簿条目重复或缺失');
    assert.ok(chapters[ch - 1]?.stages[stage - 1] && target > index, lead.title + ' 线索顺序有误');
    leads.add(lead.title);
  });
  assert.equal(leads.size, 20, '调查簿缺少线索');
  assert.equal(scenes.length, 200, '关卡数量异常');
  assert.ok(
    scenes.every(({ dialogue }) => dialogue.every(([who, line]) => who.trim() === who && line.trim() === line)),
    '对白含多余空格'
  );
  assert.equal(sets.size, 200, '敌军阵容重复');
  assert.equal(seen.size, 200, '关卡剧情重复');
  for (const name of [...heroes, '卢教官', '章书军']) assert.ok(cast.has(name));
  const coda = chapters.at(-1).coda;
  assert.ok(coda?.length && coda.every(([who, line]) => who && line.trim()), '终幕对白不完整');
  for (const name of [...heroes, '章书军', '卢教官']) {
    assert.ok(
      coda.some(([who]) => who === name),
      name + '缺少终幕对白'
    );
  }
  const storyImages = Array.from(
    page.matchAll(
      /^\.(?:land[1-6]|keySet[0-4]|cityPrint|encounter[01]|castCut3\.[^{]+)\{background-image:url\(\.\/(art\/[^)]+)\)\}/gm
    ),
    (m) => m[1]
  );
  assert.ok(new Set(storyImages).size === 20 && storyImages.every((rel) => artwork.has(rel)), '剧情插画缺失');
  const final = chapters.at(-1).stages.at(-1);
  assert.equal(final.title, '章书军');
  for (const name of [...heroes, '卢教官', final.title])
    assert.ok(final.dialogue.some(([who]) => who === name));

  // 新主线按原关卡序号逐章接入，原先每十关一组的战斗配置仍在上方单独检查。
  const storyScripts = [...html.matchAll(/<script type="application\/json" id="caseStory">([\s\S]*?)<\/script>/g)];
  assert.equal(storyScripts.length, 1, '主线数据缺失或重复');
  const story = JSON.parse(storyScripts[0][1]);
  const { cases, episodes, answers, perCase } = story;
  assert.equal(story.title, '替罪人');
  assert.equal(story.months, 4, '主线时间应为四个月');
  assert.equal(cases.length, 10, '主线应有十案');
  assert.equal(perCase, 20, '每二十章结一案');
  const chapterCount = perCase * cases.length;
  assert.equal(chapterCount, scenes.length, '每章末关对应一场原版战斗');
  const filled = (s) => typeof s === 'string' && s.length > 0 && s.trim() === s;
  assert.ok(cases.every((c) => c.length === 2 && c.every(filled)), '案名或结案梗概缺失');
  for (const column of [0, 1])
    assert.equal(new Set(cases.map((c) => c[column])).size, cases.length, '案名或结案梗概重复');
  assert.equal(story.perChapter,10);
  assert.equal(story.chapters.length,200);
  assert.equal(episodes.length,2000);
  assert.equal(story.chapters[0].date,'三月十八日');
  assert.equal(story.chapters.at(-1).date,'七月十八日');
  assert.doesNotMatch(JSON.stringify(story),/三月十二日|建羊|湖朵城/);
  assert.equal(story.exams.length,10);
  assert.equal(story.exams.flat().length,21);
  for (const group of story.exams) for(const [title,record,q,options,answer,hint,proof] of group) {
    assert.ok([title,record,q,...options,hint,proof].every(filled));
    assert.equal(new Set(options).size,3);
    assert.ok(Number.isInteger(answer)&&answer>=0&&answer<3);
  }
  assert.equal(episodes.filter(e=>e.quiz).length,24);
  for(const ep of episodes){
    assert.ok([...ep.lead,...ep.tail].filter(([name])=>name!=='旁白').length>=25,ep.title);
    if(ep.quiz)assert.ok(ep.quiz.options.length===3&&ep.quiz.options[ep.quiz.answer]&&ep.quiz.feedback,ep.title);
  }
  const seenStages=new Set(), firstCast=new Set();
  for(const [index,book] of story.chapters.entries()) {
    assert.equal(book.note.length,3);
    assert.ok([book.title,book.area,book.date,...book.note].every(filled));
    const part=episodes.slice(index*10,index*10+10);
    assert.equal(part.length,10);
    assert.equal(new Set(part.map(ep=>ep.title)).size,10,'章内关名重复，第 '+(index+1)+' 章');
    for(const ep of part) {
      const {title,lead,tail,place,afterPlace}=ep;
      assert.ok(filled(title)&&lead.length&&tail.length);
      assert.ok([place,afterPlace].every(x=>Number.isInteger(x)&&x>=0&&x<=23));
      for(const row of [...lead,...tail]){
        assert.ok(row.length===2&&row.every(filled));
        if(!index)firstCast.add(row[0]);
      }
      seenStages.add(JSON.stringify([lead,tail]));
    }
  }
  for (const key of ['title','lead','tail'])
    assert.equal(new Set(episodes.map(ep=>JSON.stringify(ep[key]))).size,2000,'重复的段落或关名 '+key);
  assert.equal(seenStages.size,2000,'关卡全文重复');
  assert.equal(new Set(story.chapters.map(c=>c.title)).size,200,'章名重复');
  for(const name of [...heroes,'卢教官','章书军','你'])assert.ok(firstCast.has(name),name);
  assert.doesNotMatch(JSON.stringify(episodes.slice(0,40)),/墨点|贪污|商行原始分账/);
  assert.match(story.chapters[3].note[0],/墨点/);
  assert.match(story.chapters[3].note[1],/签名很可能不是独立写下/);
  assert.match(story.chapters[3].note[2],/同号存根/);
  assert.match(JSON.stringify(episodes.slice(1800)),/章书军/);
  assert.doesNotMatch(JSON.stringify(episodes),/待续|待补写|稍后开放/);
  // 自检与浏览器运行相同的关卡构造代码，按卡种和张数比较，忽略排列顺序。
  const start=html.indexOf('function buildCampaign(levels)');
  const end=html.indexOf('const mainStory =',start);
  assert.ok(start>0 && end>start);
  const baseArmy=scenes.map((s,c)=>{
    const ch=Math.floor(c/10),j=c%10;
    const roster=chapters[ch].roster;
    return {...s,ch,j,ids:Array.from(s.layout,x=>'c'+String(roster[x]).padStart(2,'0')),star:Math.floor(c/50),boss:j===9,base:rules.QUEST_REWARDS[j===9?2:j===4||j===8?1:0]};
  });
  const runtime=new Script(html.slice(start,end)+'\nbuildCampaign(baseArmy)');
  const campaign=runtime.runInNewContext({baseArmy,chapters,cid3:n=>'c'+String(n).padStart(2,'0'),cardsById:new Map(cards.map(c=>[c.id,c])),QUEST_REWARDS:rules.QUEST_REWARDS},{timeout:3000});
  assert.equal(campaign.length,2000);
  const signatures=new Set();
  for(const [k,l] of campaign.entries()){
    assert.equal(l.k,k);
    assert.equal(l.ch,Math.floor(k/10));
    assert.equal(l.j,k%10);
    assert.equal(l.star,Math.floor(k/500));
    assert.ok(l.ids.length && l.ids.every(id=>cardCosts.has(id)));
    assert.equal(l.boss,k%100===99);
    assert.equal(l.base,rules.QUEST_REWARDS[l.boss?2:[4,8].includes(l.j)||l.j===9&&[4,8].includes(l.ch%10)?1:0]);
    if(l.j!==9)assert.ok(filled(l.tip));
    if(l.j===9)assert.equal(l.ids.join(),baseArmy[l.ch].ids.join());
    signatures.add([...l.ids].sort().join(','));
  }
  assert.equal(signatures.size,2000,'相同敌阵重复出现');
  assert.equal(answers.with[0], '我陪你来');
  assert.equal(answers.ask[0], '你先养伤，我替你问');
  assert.ok([answers.with[1], answers.ask[1]].every(filled) && answers.with[1] !== answers.ask[1], '第五章的两种回应必须不同');
  assert.deepEqual(rules.QUEST_REWARDS, [20000, 50000, 100000]);
  assert.deepEqual(rules.STAR_CHAPTERS, [1, 6, 11, 16]);
  assert.equal(rules.FIRST_WIN_BONUS, 20000);
  assert.equal(rules.signValues3.length, 7);
  assert.ok(rules.signValues3.every((v) => Number.isSafeInteger(v) && v > 0));
  assert.equal(rules.DECK_SLOTS, 5);
  assert.equal(rules.DRAW_PRICE, 10000);
  assert.equal(rules.REPLAY_DIVISOR, 5);
  assert.equal(rules.OFFER_SIZE, 3);
  assert.deepEqual(
    rules.BASES.map(({ maxHp, regen }) => [maxHp, regen]),
    [
      [1740, 290],
      [2100, 350],
      [2520, 420],
      [3000, 500]
    ],
    '大本营数值不符'
  );
  assert.equal(rules.ROUND_LIMIT, 60);
  assert.equal(rules.FATIGUE_BASE, 300);
  assert.equal(rules.FATIGUE_STEP, 200);
  const guide = fs.readFileSync(path.join(__dirname, '使用说明.txt'), 'utf8');
  for (const entry of [
    'game.html',
    'art',
    'audio',
    'npm ci',
    'npm start',
    'npm test',
    '画面设置',
    '牌堆与墓地',
    '导出存档',
    '导入存档',
    '锁定卡组'
  ]) {
    assert.ok(guide.includes(entry), '使用说明缺少 ' + entry);
  }
  for (const key of ['FIRST_WIN_BONUS', 'LESSON_REWARD', 'DRAW_PRICE']) {
    const value = rules[key].toLocaleString('zh-CN');
    assert.ok(guide.includes(value), '使用说明未列出金额 ' + value);
  }
  assert.ok(
    guide.includes(chapterCount + ' 章、' + episodes.length + ' 关'),
    '章节数或关卡数与说明不一致'
  );
  assert.ok(guide.split('\n')[0].includes(pkg.version), '使用说明与游戏版本不一致');
  assert.ok(guide.includes('152266') && guide.includes('章书军'), '使用说明缺少测试账号或校长姓名');
  assert.equal(rules.LESSON_REWARD, 50000);
  assert.deepEqual(rules.needs3, [10, 20, 50, 100]);
  const uiIds = [...html.matchAll(/\bid="([A-Za-z][\w-]*)"/g)].map((m) => m[1]);
  const staticIds = [
    ...html
      .split('<body>')[1]
      .split('<script type="application/json"')[0]
      .matchAll(/\bid="([A-Za-z][\w-]*)"/g)
  ].map((m) => m[1]);
  assert.equal(staticIds.length, new Set(staticIds).size, '界面元素编号重复');
  for (const id of ['duelRanks3', 'duelInfo3', 'portal3', 'file3', 'draftPlayerTag', 'signBtn3'])
    assert.ok(uiIds.includes(id), id);

  assert.deepEqual(rules.DUEL_REWARDS, [10000, 5000, 2000]);
  assert.equal(
    rules.signValues3.reduce((a, b) => a + b, 0),
    50000
  );
  console.log(
    '检查通过。《替罪人》全线四个月、十案、200 章、2000 关，已核对 2000 组战前战后剧情、2000 种敌阵、200 篇案卷、十案推理和两种承诺回应。3.6.1 原始配置校验一致，已核对 4 档大本营、53 张卡牌、45 个技能、旧篇档案、76 张图片、53 张动态立绘、5 首音乐、脚本、版本和使用说明。'
  );
  process.exit(0);
}
const { WebSocketServer, WebSocket } = require('ws');

const SERVICE_VERSION = 49;
const { version: gameVersion, name: service } = require('./package.json');
const rawPort = Number(process.env.PORT || 8787);
const PORT = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 8787;
const ROOM_TTL = 30 * 60 * 1000;
const MAX_PAYLOAD = 1024 * 1024;
const MAX_ROOMS = 500;
const MSG_RATE = 240;
const SNAP_RATE = 600;
const rawGrace = Number(process.env.PROMOTE_GRACE_MS || 20000);
const PROMOTE_GRACE = Number.isFinite(rawGrace) && rawGrace >= 1000 ? rawGrace : 20000;

const rooms = new Map();
const PLAYER_ROLES = ['host', 'guest', 'guest2'];
const SPEC_ROLES = ['spec1', 'spec2'];
const ROLE_LIST = [...PLAYER_ROLES, ...SPEC_ROLES];
const spectatorSeats = (room) => (room.hostSpectator ? SPEC_ROLES.slice(0, 1) : SPEC_ROLES);
const validRoomCode = (code) => code.length === ROOM_LEN && /^\d+$/.test(code);
const ALLOWED_EMOJI = new Set(['😀', '👍', '🔥', '😮', '👏', '🤔', '😭', '🎉']);
const MSG_TOKEN_INVALID = '原席位已失效，请重新加入房间';

const files = new Map([
  ...Array.from(artwork, (rel) => ['/' + rel, [rel, 'image/webp']]),
  ...Array.from(musicFiles.keys(), (rel) => ['/' + rel, [rel, 'audio/mpeg']])
]);

// 页面只压缩一次。图片文件名含内容摘要，浏览器可以跨局复用。
const { gzipSync, brotliCompressSync, constants: zlib } = require('zlib');
const entry = Buffer.from(page);
const variants = {
  identity: entry,
  gzip: gzipSync(entry, { level: 6 }),
  br: brotliCompressSync(entry, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } })
};
const tags = Object.fromEntries(
  Object.entries(variants).map(([name, buf]) => [
    name,
    '"' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) + '"'
  ])
);
function cached(req, tag) {
  return (req.headers['if-none-match'] || '')
    .split(',')
    .some((x) => x.trim() === '*' || x.trim().replace(/^W\//, '') === tag);
}
function serveEntry(req, res) {
  const accept = (req.headers['accept-encoding'] || '').toLowerCase().split(',');
  const offered = new Map(
    accept.map((item) => {
      const [method, q] = item.trim().split(/\s*;\s*q\s*=\s*/);
      return [method, q === undefined ? 1 : Number(q)];
    })
  );
  // 仅在明确优先原文或不接受压缩时，发送未压缩页面。
  let coding = 'identity',
    best = offered.get('identity') ?? 0;
  for (const name of ['br', 'gzip']) {
    const score = offered.get(name) ?? offered.get('*') ?? 0;
    if (Number.isFinite(score) && score > 0 && score <= 1 && score > best) {
      best = score;
      coding = name;
    }
  }
  if (coding === 'identity' && (offered.get('identity') ?? offered.get('*')) === 0) {
    res.writeHead(406, { Vary: 'Accept-Encoding' });
    return res.end();
  }
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    Vary: 'Accept-Encoding',
    ETag: tags[coding],
    'X-Content-Type-Options': 'nosniff'
  };
  if (coding !== 'identity') headers['Content-Encoding'] = coding;
  if (cached(req, headers.ETag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const buf = variants[coding];
  headers['Content-Length'] = buf.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}
function serveFile(req, res, [file, type]) {
  const target = path.join(__dirname, file);
  fs.stat(target, (err, stat) => {
    if (res.destroyed) return;
    if (err || !stat.isFile() || !stat.size) {
      res.writeHead(err && err.code !== 'ENOENT' ? 500 : 404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('文件读取失败，请检查游戏文件是否完整。');
    }
    const music = type === 'audio/mpeg';
    const etag = music
      ? `"${musicFiles.get(file).slice(0, 16)}-${stat.size}-${Math.trunc(stat.mtimeMs)}"`
      : '"' + file.slice(-21, -5) + '"';
    const headers = {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': music ? 'public, max-age=86400' : 'public, max-age=31536000, immutable',
      ETag: etag
    };
    if (music) headers['Accept-Ranges'] = 'bytes';
    if (cached(req, etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    let start = 0,
      end = stat.size - 1,
      status = 200;
    if (music) {
      const range = req.method === 'GET' && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (range && (range[1] || range[2]) && (!req.headers['if-range'] || req.headers['if-range'] === etag)) {
        if (range[1]) {
          start = Number(range[1]);
          if (range[2]) end = Math.min(end, Number(range[2]));
        } else start = Math.max(0, stat.size - Number(range[2]));
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
          return res.end();
        }
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      }
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const source = fs.createReadStream(target, { start, end });
    res.once('close', () => source.destroy());
    source.once('error', () => res.destroy());
    source.pipe(res);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('请求无效');
  }
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(
      JSON.stringify({
        ok: true,
        service,
        gameVersion,
        version: SERVICE_VERSION,
        roomLen: ROOM_LEN,
        rooms: rooms.size,
        promoteGraceMs: PROMOTE_GRACE,
        uptime: Math.round(process.uptime())
      })
    );
  }

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  if (url.pathname === '/ws') {
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('请在游戏中创建或加入房间。');
  }
  const route = ['/', '/index.html'].includes(url.pathname) ? '/game.html' : url.pathname;
  if (route === '/game.html') return serveEntry(req, res);
  const file = files.get(route);
  if (file) return serveFile(req, res, file);
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('页面不存在');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_PAYLOAD });

const send = (ws, obj) => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
};
const token = () => crypto.randomBytes(9).toString('hex');
const isPlayerRole = (role) => PLAYER_ROLES.includes(role);
const isSpecRole = (role) => SPEC_ROLES.includes(role);
const peerOf = (room, ws) =>
  ws.netRole === 'host'
    ? room.guest || room.guest2
    : ws.netRole === 'guest' || ws.netRole === 'guest2'
      ? room.host
      : null;
const isOpen = (ws) => !!(ws && ws.readyState === WebSocket.OPEN);
const roleOf = (room, ws) => ROLE_LIST.find((r) => room && room[r] === ws) || null;
function roleName(room, role) {
  if (role === 'host') return room.hostSpectator ? '房主（观战席 1）' : '房主';
  if (isSpecRole(role)) return '观战席 ' + specSeatOf(room, role);
  return sideName(sideOfRole(room, role)) + '玩家';
}
const sideName = (side) => (side === 1 ? '蓝方' : side === 2 ? '红方' : '观战');
const connsOf = (room) => ROLE_LIST.map((r) => room[r]).filter(isOpen);
function specSeatOf(room, role) {
  if (role === 'host' && room.hostSpectator) return 1;
  return isSpecRole(role) ? SPEC_ROLES.indexOf(role) + 1 + Number(room.hostSpectator) : 0;
}
function setWaitingForRole(room, role, value) {
  if (value) room.waiting.add(role);
  else room.waiting.delete(role);
}
function roomRoster(room) {
  return {
    t: 'room',
    room: room.code,
    players: { host: isOpen(room.host), guest: isOpen(room.guest), guest2: isOpen(room.guest2) },
    specs: { spec1: isOpen(room.spec1), spec2: isOpen(room.spec2) },
    sides: room.sides,
    fullStars: room.fullStars,
    hostSpectator: !!room.hostSpectator
  };
}
function broadcastRoom(room) {
  if (!room) return;
  const msg = roomRoster(room);
  for (const ws of connsOf(room)) send(ws, msg);
}

function newCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(crypto.randomInt(0, 10 ** ROOM_LEN)).padStart(ROOM_LEN, '0');
    if (!rooms.has(c)) return c;
  }
  return null;
}
const touch = (room) => {
  if (room) room.last = Date.now();
};
const clearAbsence = (room) => {
  if (room && room.absenceTimer) {
    clearTimeout(room.absenceTimer);
    room.absenceTimer = null;
  }
};

function sideOfRole(room, role) {
  if (!room || !role) return 0;
  if (role === 'host') return room.hostSpectator ? 0 : room.sides.host || 0;
  if (role === 'guest') return room.sides.guest || 0;
  if (role === 'guest2') return room.sides.guest2 || 0;
  return 0;
}
// 给重连玩家保留对方的牌堆张数，隐藏对方的候选牌、牌堆明细和出牌选择。
function scrubSide(view, side) {
  if (!view || typeof view !== 'object') return view;
  const out = Object.assign({}, view);
  if (side === 0) return out;
  const opponent = side === 1 ? 2 : 1;
  const key = 'p' + opponent;
  const player = view[key];
  if (Array.isArray(player?.queue)) {
    out[key] = { ...player, ranks: undefined, queue: Array(player.queue.length).fill(null) };
  }
  if (view.offers) out.offers = { ...view.offers, [opponent]: [] };
  if (view.deployPicks) out.deployPicks = { ...view.deployPicks, [opponent]: null };
  return out;
}
const viewOf = (room, role) => {
  const s = room && room.snapshot;
  if (!s) return null;
  const side = sideOfRole(room, role);
  const view = s.g;
  if (!view) return null;
  return {
    view: scrubSide(view, side),
    log: s.log || [],
    state: s.state || 'playing',
    result: s.result || null
  };
};

function scheduleHostAbsence(room) {
  clearAbsence(room);
  const code = room.code;
  room.absenceTimer = setTimeout(() => {
    const r = rooms.get(code);
    if (r !== room) return;
    clearAbsence(r);
    if (r.host) return;
    const heirRole = isOpen(r.guest) ? 'guest' : isOpen(r.guest2) ? 'guest2' : null;
    if (!heirRole) return;
    const heir = r[heirRole];
    if (!r.snapshot) {
      closeRoom(r, '房主未能重连，请重新创建或加入房间');
      return;
    }
    // 接管时保留双方原有阵营和重连凭证，确保重连后仍按原阵营显示候选牌。
    const newHostSide = r.sides[heirRole];
    const otherRole = r.hostSpectator ? (heirRole === 'guest' ? 'guest2' : 'guest') : 'host';
    const guest = r[otherRole],
      guestToken = r.tokens[otherRole];
    const tk = r.tokens[heirRole];
    r.hostSpectator = false;
    r.sides = { host: newHostSide, guest: 3 - newHostSide, guest2: 0 };
    r.waiting.clear();
    r.guest = guest;
    r.guest2 = null;
    r.tokens.guest = guestToken;
    r.tokens.guest2 = null;
    r.host = heir;
    r.tokens.host = tk;
    heir.netRole = 'host';
    if (isOpen(guest)) guest.netRole = 'guest';
    send(heir, { t: 'promoted', room: code, role: 'host', side: newHostSide, token: tk, snapshot: r.snapshot });
    if (isOpen(guest)) {
      send(guest, {
        ...roomRoster(r),
        t: 'resumed',
        role: 'guest',
        side: r.sides.guest,
        token: guestToken,
        awaitingRole: false,
        view: viewOf(r, 'guest')
      });
      send(guest, { t: 'peer', on: true });
    }
    broadcastRoom(r);
    send(heir, { t: 'peer', on: isOpen(guest), reconnecting: !isOpen(guest) });
    console.log(`[房间 ${code}] 房主未返回，房主权限已转给${sideName(newHostSide)}`);
  }, PROMOTE_GRACE);
  if (room.absenceTimer.unref) room.absenceTimer.unref();
}

function ensureHostAbsence(room) {
  if (
    room &&
    !room.host &&
    (room.guest || room.guest2) &&
    (isOpen(room.guest) || isOpen(room.guest2)) &&
    !room.absenceTimer
  )
    scheduleHostAbsence(room);
}

function closeRoom(room, msg) {
  clearAbsence(room);
  rooms.delete(room.code);
  for (const socket of connsOf(room)) {
    socket.netRoom = socket.netRole = socket.netToken = null;
    send(socket, { t: 'closed', msg });
  }
}

function detach(ws) {
  const room = rooms.get(ws.netRoom);
  const role = ws.netRole;
  if (!room || room[role] !== ws) return;
  const waiting = room.waiting.delete(role);
  room[role] = room.tokens[role] = null;
  ws.netRoom = ws.netRole = ws.netToken = null;
  // 房主退出或对局中的玩家退出时关闭房间。其余情况只释放该席位。
  if (role === 'host' || (room.snapshot && isPlayerRole(role))) {
    closeRoom(room, role === 'host' ? '房主已退出，房间已关闭' : '玩家已退出，房间已关闭');
  } else {
    if (isPlayerRole(role) && !waiting) send(room.host, { t: 'peer', on: false, vacant: true, seat: role });
    broadcastRoom(room);
  }
  console.log(`[房间 ${room.code}] ${roleName(room, role)}已退出`);
}

function attach(ws, room, role, tk) {
  const prev = room[role];
  if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {
    send(prev, { t: 'replaced' });
    try {
      prev.close();
    } catch (_) {}
  }
  if (role === 'host') clearAbsence(room);
  room[role] = ws;
  room.tokens[role] = tk;
  ws.netRoom = room.code;
  ws.netRole = role;
  ws.netToken = tk;
  touch(room);
}

function handle(ws, raw) {
  let m;
  try {
    m = JSON.parse(String(raw));
  } catch (_) {
    return;
  }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;

  const now = Date.now();
  if (!ws.rateAt || now - ws.rateAt > 60000) {
    ws.rateAt = now;
    ws.rateCount = 0;
    ws.snapCount = 0;
  }

  if (m.t === 'snapshot') {
    if (++ws.snapCount > SNAP_RATE) return;
  } else if (++ws.rateCount > MSG_RATE) return;

  switch (m.t) {
    case 'leave':
      detach(ws);
      break;
    case 'create': {
      const own = rooms.get(ws.netRoom);
      const replacesRoom = own && (own.host === ws || (own.snapshot && isPlayerRole(ws.netRole)));
      if (rooms.size - (replacesRoom ? 1 : 0) >= MAX_ROOMS)
        return send(ws, { t: 'error', code: 'ROOM_FULL', msg: '房间数已达上限，请稍后重试' });
      const code = newCode();
      if (!code) return send(ws, { t: 'error', code: 'NO_CODE', msg: '暂无可用房号，请稍后重试' });
      detach(ws);

      const hostSpectator = m.side === 0;
      const hostSide = hostSpectator ? 0 : m.side === 2 ? 2 : 1;
      const sides = hostSpectator
        ? { host: 0, guest: 1, guest2: 2 }
        : { host: hostSide, guest: 3 - hostSide, guest2: 0 };
      const room = {
        code,
        host: null,
        guest: null,
        guest2: null,
        spec1: null,
        spec2: null,
        tokens: { host: null, guest: null, guest2: null, spec1: null, spec2: null },
        sides,
        hostSpectator,
        fullStars: m.fullStars === true,
        waiting: new Set(),
        snapshot: null,
        absenceTimer: null,
        last: now
      };
      rooms.set(code, room);
      attach(ws, room, 'host', token());
      send(ws, {
        t: 'created',
        room: code,
        role: 'host',
        side: hostSide,
        spectator: hostSpectator,
        fullStars: room.fullStars,
        sides,
        token: ws.netToken
      });
      broadcastRoom(room);
      console.log(
        `[房间 ${code}] 创建 · ${hostSpectator ? '房主观战' : '房主 · ' + sideName(hostSide)} · ${hostSpectator ? '2 个对局席开放' : '观战席 2'}`
      );
      break;
    }
    case 'join': {
      const code = String(m.room || '').trim();
      if (!validRoomCode(code))
        return send(ws, { t: 'error', code: 'BAD_ROOM', msg: '请输入 ' + ROOM_LEN + ' 位数字房号' });
      const room = rooms.get(code);
      if (!room) return send(ws, { t: 'error', code: 'ROOM_NOT_FOUND', msg: '房间不存在，请核对 4 位房号' });

      if (!isOpen(room.host) && !room.snapshot)
        return send(ws, { t: 'error', code: 'HOST_OFFLINE', msg: '房主正在重连，请稍后再加入' });
      if (room.host === ws) return send(ws, { t: 'error', code: 'SELF_JOIN', msg: '你已在此房间' });

      const existing = roleOf(room, ws);
      if (existing) {
        const side = sideOfRole(room, existing);
        const awaitingRole = room.waiting.has(existing);
        send(ws, {
          t: 'joined',
          room: code,
          role: existing,
          seat: specSeatOf(room, existing),
          side,
          sides: room.sides,
          fullStars: room.fullStars,
          inGame: !!room.snapshot,
          view: viewOf(room, existing),
          token: ws.netToken,
          hostSpectator: !!room.hostSpectator,
          awaitingRole
        });
        if (existing === 'guest' || existing === 'guest2') {
          const hp = isOpen(room.host);
          send(ws, { t: 'peer', on: hp });
          if (hp && !awaitingRole) send(room.host, { t: 'peer', on: true });
        }
        broadcastRoom(room);
        break;
      }

      let role = null;
      if (!m.spectate && !room.snapshot) {
        if (room.hostSpectator) {
          if (!isOpen(room.guest)) role = 'guest';
          else if (!isOpen(room.guest2)) role = 'guest2';
        } else if (isOpen(room.host) && !isOpen(room.guest)) role = 'guest';
      }
      if (!role) role = spectatorSeats(room).find((r) => !isOpen(room[r]));
      if (!role) return send(ws, { t: 'error', code: 'ROOM_FULL', msg: '房间已满，请加入其他房间' });
      detach(ws);
      attach(ws, room, role, token());
      const awaitingRole = !m.spectate && !room.snapshot && !room.hostSpectator;
      setWaitingForRole(room, role, awaitingRole);
      const side = sideOfRole(room, role);
      send(ws, {
        t: 'joined',
        room: code,
        role,
        seat: specSeatOf(room, role),
        side,
        sides: room.sides,
        fullStars: room.fullStars,
        inGame: !!room.snapshot,
        view: viewOf(room, role),
        token: ws.netToken,
        hostSpectator: !!room.hostSpectator,
        awaitingRole
      });

      if (role === 'guest' || role === 'guest2') {
        const hp = isOpen(room.host);
        send(ws, { t: 'peer', on: hp });
        if (hp && !awaitingRole) send(room.host, { t: 'peer', on: true });
      }
      broadcastRoom(room);
      console.log(`[房间 ${code}] ${roleName(room, role)} 加入房间`);
      break;
    }
    case 'role': {
      if (!ws.netRoom || !ws.netRole) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (ws.netRole === 'host')
        return send(ws, { t: 'error', code: 'HOST_ROLE_LOCKED', msg: '房主不能更换身份' });
      if (room.snapshot) return send(ws, { t: 'error', code: 'ROLE_LOCKED', msg: '对局已开始，不能更换身份' });
      let target = null;
      const specPool = spectatorSeats(room);
      if (m.role === 'guest') target = 'guest';
      else if (m.role === 'guest2' && room.hostSpectator) target = 'guest2';
      else if (m.role === 'spec' || m.role === 'spectate')
        target = specPool.find((r) => !isOpen(room[r]) || room[r] === ws) || null;
      else if (specPool.includes(m.role)) target = m.role;
      if (!target || (target !== ws.netRole && isOpen(room[target])))
        return send(ws, { t: 'error', code: 'ROLE_TAKEN', msg: '该席位已被占用，请选择其他席位' });
      if ((target === 'guest' || target === 'guest2') && !isOpen(room.host))
        return send(ws, { t: 'error', code: 'HOST_OFFLINE', msg: '房主已离线，请等待重连' });
      const oldRole = ws.netRole,
        tk = ws.netToken;
      if (target !== oldRole) {
        room[oldRole] = null;
        room.tokens[oldRole] = null;
        attach(ws, room, target, tk);
        if ((oldRole === 'guest' || oldRole === 'guest2') && isOpen(room.host))
          send(room.host, { t: 'peer', on: false, roleChanged: true, seat: oldRole });
        console.log(`[房间 ${room.code}] ${roleName(room, oldRole)} → ${roleName(room, target)}（身份选择）`);
      }

      setWaitingForRole(room, oldRole, false);
      if (oldRole !== target) setWaitingForRole(room, target, false);
      if ((target === 'guest' || target === 'guest2') && isOpen(room.host))
        send(room.host, { t: 'peer', on: true });
      const side = sideOfRole(room, target);
      send(ws, {
        t: 'role',
        room: room.code,
        role: target,
        side,
        seat: specSeatOf(room, target),
        sides: room.sides,
        fullStars: room.fullStars,
        hostSpectator: !!room.hostSpectator,
        token: tk,
        view: viewOf(room, target)
      });
      broadcastRoom(room);
      break;
    }
    case 'resume': {
      const code = String(m.room || '').trim();
      if (!validRoomCode(code)) return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: MSG_TOKEN_INVALID });
      const room = rooms.get(code);
      if (!room) return send(ws, { t: 'error', code: 'ROOM_EXPIRED', msg: '房间已关闭，请重新创建或加入房间' });
      const role =
        ROLE_LIST.includes(m.role) &&
        typeof m.token === 'string' &&
        m.token &&
        ROLE_LIST.find((name) => room.tokens[name] === m.token);
      if (!role) return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: MSG_TOKEN_INVALID });
      if (ws.netRoom && (ws.netRoom !== room.code || ws.netRole !== role))
        return send(ws, { t: 'error', code: 'SELF_JOIN', msg: '请先退出当前房间' });
      attach(ws, room, role, m.token);
      if (role === 'guest' || role === 'guest2') ensureHostAbsence(room);
      const side = sideOfRole(room, role);
      const ack = {
        ...roomRoster(room),
        t: 'resumed',
        role,
        side,
        seat: specSeatOf(room, role),
        token: m.token,
        awaitingRole: room.waiting.has(role)
      };
      if (room.snapshot && role === 'host') ack.snapshot = room.snapshot;
      else if (room.snapshot) ack.view = viewOf(room, role);
      send(ws, ack);
      if (role === 'host') {
        const peers = ['guest', 'guest2'].filter((seat) => isOpen(room[seat]) && !room.waiting.has(seat));
        send(ws, { t: 'peer', on: peers.length > 0 });
        for (const seat of peers) send(room[seat], { t: 'peer', on: true });
      } else if (isPlayerRole(role)) {
        const on = isOpen(room.host);
        send(ws, { t: 'peer', on });
        if (on && !ack.awaitingRole) send(room.host, { t: 'peer', on: true });
      }
      broadcastRoom(room);
      console.log(`[房间 ${room.code}] ${roleName(room, role)} 重连成功`);
      break;
    }
    case 'snapshot': {
      if (!ws.netRoom || ws.netRole !== 'host') return;
      const room = rooms.get(ws.netRoom);
      if (!room || room.host !== ws) return;
      if (m.data === null) {
        room.snapshot = null;
        touch(room);
        return;
      }
      if (!m.data?.g || !['stable', 'resolve', 'ended'].includes(m.data.phase)) return;
      room.snapshot = m.data;
      touch(room);
      break;
    }
    case 'msg': {
      if (!ws.netRoom || !ws.netRole) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (!m.data || typeof m.data !== 'object') return;
      if (room.waiting.has(ws.netRole)) return;
      if (m.data.type === 'deck') {
        if (room.snapshot || !['guest', 'guest2'].includes(ws.netRole)) return;
        const { deck, stars } = m.data;
        if (!validDeck(deck, stars))
          return send(ws, {
            t: 'error',
            code: 'BAD_DECK',
            msg: '卡组或星级不符合规则，请检查卡组和游戏版本。'
          });
        m.data = { type: 'deck', deck, stars: Object.fromEntries(deck.map((id) => [id, stars[id]])) };
      }
      if (ws.netRole === 'host') {
        const to = typeof m.data.to === 'string' ? m.data.to : '';
        if (to && ROLE_LIST.includes(to) && to !== 'host') {
          if (isOpen(room[to])) send(room[to], { t: 'msg', from: 'host', data: m.data });
          touch(room);
        } else {
          const targets = connsOf(room).filter((target) => target !== ws);
          for (const target of targets) send(target, { t: 'msg', from: 'host', data: m.data });
          if (targets.length) touch(room);
        }
      } else if (ws.netRole === 'guest' || ws.netRole === 'guest2') {
        if (isOpen(room.host)) {
          send(room.host, { t: 'msg', from: ws.netRole, data: m.data });
          touch(room);
        }
      }
      break;
    }
    case 'emoji': {
      if (!ws.netRoom) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (!isSpecRole(ws.netRole) && !(ws.netRole === 'host' && room.hostSpectator)) return;
      const emoji = typeof m.emoji === 'string' ? m.emoji : '';
      if (!ALLOWED_EMOJI.has(emoji)) return;
      const seat = specSeatOf(room, ws.netRole);
      const msg = { t: 'emoji', from: ws.netRole, seat, emoji };
      for (const target of connsOf(room)) send(target, msg);
      touch(room);
      break;
    }
    default:
      break;
  }
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('message', (raw) => {
    try {
      handle(ws, raw);
    } catch (e) {
      console.error('[联机消息]', e.message);
    }
  });
  ws.on('close', () => {
    const room = rooms.get(ws.netRoom);
    if (!room || room[ws.netRole] !== ws) return;
    const role = ws.netRole;
    room[role] = null;
    const peer = peerOf(room, ws);
    if (role === 'host') {
      for (const seat of ['guest', 'guest2']) {
        const target = room[seat];
        if (isOpen(target)) send(target, { t: 'peer', on: false, reconnecting: true });
      }
    } else if (isOpen(peer) && !room.waiting.has(role)) {
      send(peer, { t: 'peer', on: false, reconnecting: true, seat: role });
    }
    if (role === 'host' && (isOpen(room.guest) || isOpen(room.guest2))) scheduleHostAbsence(room);
    broadcastRoom(room);
    console.log(
      `[房间 ${room.code}] ${roleName(room, role)} 离线${role === 'host' ? ' · 房主重连宽限 ' + PROMOTE_GRACE / 1000 + 's' : ''}`
    );
  });
  ws.on('error', () => {});
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {}
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (isOpen(room.host) || isOpen(room.guest) || isOpen(room.guest2)) {
      room.last = now;
      continue;
    }
    if (now - room.last > ROOM_TTL) {
      for (const ws of connsOf(room)) {
        send(ws, { t: 'error', code: 'ROOM_EXPIRED', msg: '房间已过期，请重新创建或加入房间' });
        try {
          ws.close(4001, 'ROOM_EXPIRED');
        } catch (_) {}
      }
      clearAbsence(room);
      rooms.delete(code);
      console.log(`[房间 ${code}] 过期清理（无对局玩家）`);
    }
  }
}, 30000).unref();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE')
    console.error(`端口 ${PORT} 已被占用。请先关闭占用端口的服务，或修改 PORT 后重试。`);
  else console.error('服务启动失败：', err.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(
    `《双城之夜》${gameVersion} 联机服务已启动 · 房号 ${ROOM_LEN} 位 · 房间上限 ${MAX_ROOMS} · 房主重连宽限 ${PROMOTE_GRACE / 1000}s`
  );
  console.log(`  本机地址：http://localhost:${PORT}`);
  let interfaces;
  try {
    interfaces = Object.values(require('node:os').networkInterfaces()).flat();
  } catch {
    interfaces = [];
  }
  const addresses = interfaces.filter((i) => i && !i.internal && i.family === 'IPv4').map((i) => i.address);
  if (!addresses.length) console.log('  请在系统网络设置中查看本机局域网 IP。');
  for (const address of new Set(addresses)) {
    console.log(`  局域网地址：http://${address}:${PORT}`);
  }
});
