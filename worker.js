// Mudareb free helpers: Gemini + free OpenRouter models write ideas, judge each other, and Claude reads only the best ones.
// Keys live only in the Worker's secrets. They are never logged or returned.
import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual, createHash } from 'node:crypto';

import { env as E } from 'cloudflare:workers';
const GEM = E.GEMINI_URL || 'https://generativelanguage.googleapis.com/v1beta';
const GQ = E.GROQ_URL || 'https://api.groq.com/openai/v1';
const OR = E.OPENROUTER_URL || 'https://openrouter.ai/api/v1';
const CHINESE = ['qwen/', 'deepseek/', 'z-ai/', 'moonshotai/', 'tencent/', 'minimax/', 'baidu/'];
const DAY_CAP = +(E.DAY_CAP || 30);          // calls a day for each helper, below the free limits
const team = {
  gemini: { name: 'Gemini', key: () => E.GEMINI_API_KEY, until: 0, why: '', used: 0, day: '' },
  openrouter: { name: 'OpenRouter', key: () => E.OPENROUTER_API_KEY, until: 0, why: '', used: 0, day: '' },
  groq: { name: 'Groq', key: () => E.GROQ_API_KEY, until: 0, why: '', used: 0, day: '' },
};
const today = () => new Date().toISOString().slice(0, 10);
const nextDay = () => Date.parse(today()) + 864e5;
const sleep = (h, until, why) => { h.until = until; h.why = why; };
function awake(h) {
  if (h.day !== today()) { h.day = today(); h.used = 0; }
  if (!h.key()) return false;
  if (h.used >= DAY_CAP && Date.now() >= h.until) sleep(h, nextDay(), 'daily limit');
  return Date.now() >= h.until;
}
async function post(h, url, headers, body) {
  h.used++;
  let r;
  try { r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(55000) }); }
  catch { throw new Error(h.name + ' did not answer'); }
  if (r.ok) try { return await r.json(); } catch { throw new Error(h.name + ' was too slow'); }
  const text = await r.text().catch(() => '');
  if (r.status === 429) {
    // a daily limit sleeps until tomorrow, a minute limit sleeps for as long as the service says
    const daily = /per.?day|daily/i.test(text), wait = Math.min(3600, +r.headers.get('retry-after') || +(text.match(/retry in ([\d.]+)s/i)?.[1]) || 60);
    sleep(h, daily ? nextDay() : Date.now() + wait * 1000, daily ? 'daily limit' : 'short limit');
  } else if ([401, 402, 403].includes(r.status)) sleep(h, Date.now() + 36e5, 'the key was refused');
  throw new Error(`${h.name} answered ${r.status}`);
}
async function askGemini(prompt) {
  const j = await post(team.gemini, `${GEM}/models/${E.GEMINI_MODEL || 'gemini-flash-latest'}:generateContent`, { 'x-goog-api-key': E.GEMINI_API_KEY },
    { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 1 } });
  return j.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('') || '';
}
let models = { at: 0, ids: [] };
async function freeModels() {
  if (Date.now() - models.at < 6 * 36e5 && models.ids.length) return models.ids;
  try {
    const j = await (await fetch(OR + '/models', { signal: AbortSignal.timeout(15000) })).json();
    const free = j.data.filter(m => m.id.endsWith(':free') && +m.pricing?.prompt === 0 && +m.pricing?.completion === 0 && !/coder|vision|-vl|embed|guard|safety/i.test(m.id));
    const cn = CHINESE.map(p => free.filter(m => m.id.startsWith(p)).sort((a, b) => (b.created || 0) - (a.created || 0))[0]).filter(Boolean);
    models = { at: Date.now(), ids: [...cn.map(m => m.id), 'openrouter/free'] };
  } catch { models = { at: Date.now() - 5.5 * 36e5, ids: ['openrouter/free'] }; }
  return models.ids;
}
let lastModel = '';
async function askOpenRouter(prompt) {
  const ids = E.OPENROUTER_MODEL ? [E.OPENROUTER_MODEL] : (await freeModels()).slice(0, 3);
  // only free models are ever named, so this cannot spend money
  const j = await post(team.openrouter, OR + '/chat/completions', { authorization: 'Bearer ' + E.OPENROUTER_API_KEY }, { models: ids, messages: [{ role: 'user', content: prompt }], temperature: 1, max_tokens: 3000, reasoning: { effort: 'low', exclude: true }, provider: { sort: 'throughput' } });
  lastModel = j.model || ids[0];
  return j.choices?.[0]?.message?.content || '';
}
async function askGroq(prompt) {
  const j = await post(team.groq, GQ + '/chat/completions', { authorization: 'Bearer ' + E.GROQ_API_KEY }, { model: E.GROQ_MODEL || 'openai/gpt-oss-120b', messages: [{ role: 'user', content: prompt }], temperature: 1 });
  return j.choices?.[0]?.message?.content || '';
}
export function parse(t) {
  const a = t.indexOf('['), b = t.lastIndexOf(']');
  if (a < 0 || b < a) return [];
  try { const v = JSON.parse(t.slice(a, b + 1)); return Array.isArray(v) ? v : []; } catch { return []; }
}
const cut = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const RULES = `You help Mudareb, a Kurdish gym app, make 45 to 65 second funny 3D gym videos. The main character is a silver robot-like gym hero.
Rules: no insults about bodies, people, religion or cities. No steroids, medicines, crash diets or water cutting. Never invent a study or a number. Never ask viewers to comment or share. Dangerous lifting is never shown as correct.`;
const ASK = { gemini: askGemini, openrouter: askOpenRouter, groq: askGroq };

async function bestIdeas({ topic = '', avoid = '', count = 3 }) {
  const on = Object.keys(team).filter(k => awake(team[k])), notes = [];
  if (!on.length) return 'All helpers are asleep or have no key.\n' + status();
  const make = `${RULES}\nTopic or type: ${cut(topic, 400) || 'any: exercise form, food fact, science fact, this vs that, funny gym moment'}\nAlready made, do not repeat: ${cut(avoid, 1500) || 'nothing'}\nWrite ${on.length > 1 ? 5 : 6} different ideas, short, without long thinking. Reply with a JSON array only: [{"title":"max 10 words","hook":"first line, max 15 words","picture":"what we see, max 20 words","joke":"max 15 words","check":"the one claim a scientist must check"}]`;
  const made = await Promise.allSettled(on.map(k => ASK[k](make)));
  let ideas = [];
  made.forEach((r, i) => {
    if (r.status === 'rejected') return notes.push(r.reason.message);
    const L = parse(r.value).filter(x => x && x.title).slice(0, 6);
    if (!L.length) notes.push(team[on[i]].name + ' gave no usable ideas');
    ideas.push(...L.map(x => ({ by: on[i], title: cut(x.title, 90), hook: cut(x.hook, 130), picture: cut(x.picture, 170), joke: cut(x.joke, 130), check: cut(x.check, 150), pts: [] })));
  });
  if (!ideas.length) return 'No ideas this time. ' + notes.join('. ') + '\n' + status();
  // each helper scores every idea without knowing who wrote it; a helper's vote for its own idea counts half
  const judge = `${RULES}\nBe a strict judge. Score each idea 1 to 10: a strong first 3 seconds, funny, useful, easy to show in 3D, new, and true. Reply with a JSON array only: [{"n":1,"score":7}]\n` + ideas.map((x, i) => `${i + 1}. ${x.title} | ${x.hook} | ${x.picture} | ${x.joke}`).join('\n');
  const judges = on.filter(k => awake(team[k]));
  const votes = await Promise.allSettled(judges.map(k => ASK[k](judge)));
  votes.forEach((r, i) => {
    if (r.status === 'rejected') return notes.push(r.reason.message);
    for (const v of parse(r.value)) { const x = ideas[v?.n - 1], s = +v?.score; if (x && s >= 1 && s <= 10) x.pts.push([s, x.by === judges[i] ? .5 : 1]); }
  });
  for (const x of ideas) { const w = x.pts.reduce((a, p) => a + p[1], 0); x.score = w ? x.pts.reduce((a, p) => a + p[0] * p[1], 0) / w : 0; }
  const n = Math.max(1, Math.min(6, +count || 3));
  return ideas.sort((a, b) => b.score - a.score).slice(0, n).map((x, i) => `${i + 1}. ${x.title} (${x.score ? x.score.toFixed(1) : 'not scored'}, ${team[x.by].name})\nHook: ${x.hook}\nPicture: ${x.picture}\nJoke: ${x.joke}\nCheck: ${x.check}`).join('\n\n')
    + `\n\nFrom ${ideas.length} ideas.${notes.length ? ' ' + notes.join('. ') + '.' : ''}`;
}
async function askHelper({ job = '' }) {
  const notes = [];
  for (const k of Object.keys(team)) {
    if (!awake(team[k])) continue;
    try { const t = await ASK[k](`${RULES}\nJob: ${String(job).slice(0, 6000)}\nReply with a JSON array of short strings only.`); const L = parse(t); if (L.length) return L.slice(0, 20).map(x => '- ' + cut(typeof x === 'string' ? x : JSON.stringify(x), 600)).join('\n') + `\n(${team[k].name})`; notes.push(team[k].name + ' gave no usable answer'); }
    catch (e) { notes.push(e.message); }
  }
  return (notes.join('. ') || 'All helpers are asleep.') + '\n' + status();
}
function status() {
  return Object.values(team).map(h => { const on = awake(h); return `${h.name}: ${!h.key() ? 'no key yet' : on ? 'awake' : `asleep until ${new Date(h.until).toLocaleString('en-GB', { timeZone: 'Asia/Baghdad' })} Baghdad (${h.why})`}, ${h.used} of ${DAY_CAP} used today`; }).join('\n') + (lastModel ? `\nLast OpenRouter model: ${lastModel}` : '');
}
const RO = { readOnlyHint: true, openWorldHint: true };
const TOOLS = [
  { name: 'best_ideas', annotations: RO, description: 'Free helpers (Gemini, Groq and free OpenRouter models, Chinese ones first) write video ideas and judge each other. Returns only the best few. Send no private data. Claims still need checking.', inputSchema: { type: 'object', properties: { topic: { type: 'string', description: 'Topic or video type' }, avoid: { type: 'string', description: 'Titles from the library, the bag and today, so nothing is repeated' }, count: { type: 'integer', minimum: 1, maximum: 6 } } } },
  { name: 'ask_helper', annotations: RO, description: 'Give one awake free helper a small writing job: hooks, jokes, captions, hashtags or a first draft. Send no private data.', inputSchema: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'] } },
  { name: 'helpers_status', annotations: RO, description: 'Which free helpers are awake or asleep, and until when.', inputSchema: { type: 'object', properties: {} } },
];
const RUN = { best_ideas: bestIdeas, ask_helper: askHelper, helpers_status: async () => status() };
async function rpc(m) {
  const ok = result => ({ jsonrpc: '2.0', id: m.id, result }), bad = (code, message) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  if (m?.id === undefined) return null;
  if (m.method === 'initialize') return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mudareb-free-helpers', version: '1.0.0' } });
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: TOOLS });
  if (m.method === 'tools/call') {
    const f = Object.hasOwn(RUN, m.params?.name) && RUN[m.params.name]; if (!f) return bad(-32602, 'Unknown tool');
    try { return ok({ content: [{ type: 'text', text: await f(m.params.arguments || {}) }] }); }
    catch { return ok({ isError: true, content: [{ type: 'text', text: 'The helpers had a problem. Try again later.' }] }); }
  }
  return bad(-32601, 'Unknown method');
}
const same = (a, b) => { const h = s => createHash('sha256').update(s).digest(); return timingSafeEqual(h(a), h(b)); };
const send = (c, o) => o === undefined ? new Response(null, { status: c }) : Response.json(o, { status: c });
// one small memory for the whole team: how much each helper was used today, and until when it sleeps
export class Team extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { const v = await ctx.storage.get('team'); for (const k in v || {}) if (team[k]) Object.assign(team[k], v[k]); });
  }
  async run(m) {
    const r = await rpc(m);
    if (m?.method === 'tools/call') await this.ctx.storage.put('team', Object.fromEntries(Object.entries(team).map(([k, h]) => [k, { until: h.until, why: h.why, used: h.used, day: h.day }])));
    return r;
  }
}
export default {
  async fetch(q, env) {
    const path = new URL(q.url).pathname;
    if (path === '/health') return send(200, { ok: true });
    let given = ''; try { given = decodeURIComponent(path.slice(5)); } catch { /* bad address */ }
    if (!E.SECRET_PATH || !path.startsWith('/mcp/') || !same(given, E.SECRET_PATH)) return send(404, { error: 'not found' });
    if (q.method !== 'POST') return send(405, { error: 'POST only' });
    const b = await q.text();
    if (b.length > 1e5) return send(413, { error: 'too big' });
    let m; try { m = JSON.parse(b); } catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Bad JSON' } }); }
    const r = await env.TEAM.get(env.TEAM.idFromName('mudareb')).run(m);
    return r ? send(200, r) : send(202);
  },
};
