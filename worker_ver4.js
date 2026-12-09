// 朝ToDo ver4 - Cloudflare Worker（Web Push送信＋画像読み取り）
// 必要な設定：KV「TODO」、AI（Workers AI）、シークレット VAPID_PUBLIC / VAPID_PRIVATE、（任意）CONTACT

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};
const J = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

const b64 = (b) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
const hash = async (ep) => b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ep)));

// tz は JS の getTimezoneOffset()（日本なら -540）
function local(tz) {
  const d = new Date(Date.now() - tz * 60000).toISOString();
  return { date: d.slice(0, 10), hm: d.slice(11, 16) };
}
const mins = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

async function makeJwt(env, aud) {
  const pub = unb64(env.VAPID_PUBLIC);
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: b64(pub.slice(1, 33)), y: b64(pub.slice(33, 65)), d: env.VAPID_PRIVATE, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const enc = (o) => b64(new TextEncoder().encode(JSON.stringify(o)));
  const data =
    enc({ typ: 'JWT', alg: 'ES256' }) +
    '.' +
    enc({ aud, exp: Math.floor(Date.now() / 1000) + 43200, sub: 'mailto:' + (env.CONTACT || 'example@example.com') });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(data));
  return data + '.' + b64(sig);
}

// 中身のないプッシュを送る（中身はアプリ側が /today で取りに来る）
async function sendPush(env, endpoint) {
  const t = await makeJwt(env, new URL(endpoint).origin);
  return fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: 'vapid t=' + t + ', k=' + env.VAPID_PUBLIC, TTL: '43200', Urgency: 'high' },
  });
}


// モデルの出力から、箇条書き記号・番号・コードブロックを取り除く
const cleanList = (t) =>
  t
    .replace(/```[a-z]*/gi, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*・•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean)
    .join('\n');

const OCR_PROMPT = (today) =>
  `これは学校の試験範囲表・課題表・予定表などの画像です。画像に書かれている文字だけを使って、やることを1行1件の一覧にしてください。
規則：
- 日付が書かれている項目は、行の先頭に「月/日」を付ける（例：12/10 数学 p.40-45）。年が書かれていなければ年は付けない。
- 日付が分からない項目は、日付を付けず内容だけを書く。
- 科目名がある場合は、内容の前に付ける（例：数学 p.40-45）。
- 画像に書かれていないことを作らない。推測しない。
- 説明、見出し、番号、記号は書かず、一覧だけを出力する。
参考：今日は ${today || ''} です。`;

async function run(env) {
  const list = await env.TODO.list();
  for (const { name } of list.keys) {
    const u = JSON.parse((await env.TODO.get(name)) || 'null');
    if (!u) continue;
    const n = local(u.tz);
    const late = mins(n.hm) - mins(u.time);
    if (late < 0 || late > 180 || u.sent === n.date) continue; // 指定時刻から3時間以内だけ送る
    if (!u.items.some((i) => i.date <= n.date)) continue;
    const r = await sendPush(env, u.sub.endpoint);
    if (r.status === 404 || r.status === 410) {
      await env.TODO.delete(name);
      continue;
    }
    if (r.ok) {
      u.sent = n.date;
      await env.TODO.put(name, JSON.stringify(u));
    }
  }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const p = new URL(req.url).pathname;
    if (p === '/vapid') return J({ key: env.VAPID_PUBLIC });
    if (req.method !== 'POST') return J({ ok: true });
    const b = await req.json();
    if (p === '/sync') {
      const k = await hash(b.sub.endpoint);
      const old = JSON.parse((await env.TODO.get(k)) || '{}');
      await env.TODO.put(
        k,
        JSON.stringify({ sub: b.sub, time: b.time, tz: b.tz, items: b.items, sent: old.sent || '' })
      );
      return J({ ok: true });
    }
    if (p === '/today') {
      const u = JSON.parse((await env.TODO.get(await hash(b.endpoint))) || 'null');
      if (!u) return J({ items: [] });
      const d = local(u.tz).date;
      return J({ items: u.items.filter((i) => i.date <= d).map((i) => i.text) });
    }
    if (p === '/ocr') {
      if (!env.AI) return J({ error: 'AIが有効になっていません（wranglerの設定にAIの項目があるか確認してください）' }, 500);
      if (!b.image || b.image.length > 4000000) return J({ error: '画像がないか、大きすぎます' }, 400);
      try {
        const r = await env.AI.run('@cf/meta/llama-4-scout-17b-16e-instruct', {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: OCR_PROMPT(b.today) },
                { type: 'image_url', image_url: { url: b.image } },
              ],
            },
          ],
          max_tokens: 1500,
          temperature: 0,
        });
        const text = String(r.response ?? r.choices?.[0]?.message?.content ?? '').trim();
        return J({ text: cleanList(text) });
      } catch (e) {
        return J({ error: String((e && e.message) || e) }, 500);
      }
    }
    return J({ error: 'not found' }, 404);
  },
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(run(env));
  },
};
