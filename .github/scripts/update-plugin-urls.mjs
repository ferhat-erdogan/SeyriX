// plugins.json içindeki tüm site adreslerini (url, searchUrl, episodeUrl, resultUrlTemplate) kontrol eder.
// Bir adres başka bir alan adına yönlendiriyorsa eski adresi yeni adresle değiştirir ve "version" değerini 1 artırır.
// Dosya metin olarak düzenlenir; biçimlendirme (girinti, sıra, Türkçe karakterler) bozulmaz.

import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const URL_KEYS = ['url', 'searchUrl', 'episodeUrl', 'resultUrlTemplate'];
const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

/** JSON içindeki https adreslerinin origin'lerini (https://alan.adi) toplar. */
export function collectOrigins(node, out = new Set()) {
  if (Array.isArray(node)) {
    node.forEach((n) => collectOrigins(n, out));
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (URL_KEYS.includes(key) && typeof value === 'string') {
        if (/^https:\/\//i.test(value)) {
          try {
            out.add(new URL(value).origin);
          } catch {
            /* geçersiz adres: atla */
          }
        }
      } else {
        collectOrigins(value, out);
      }
    }
  }
  return out;
}

/** "www.hdfilmcehennemi.ws" -> "hdfilmcehennemi" */
export function brandOf(host) {
  const labels = host.toLowerCase().replace(/^www\./, '').split('.');
  return labels.length >= 2 ? labels[labels.length - 2] : labels[0];
}

export function sameBrand(hostA, hostB) {
  const a = brandOf(hostA);
  const b = brandOf(hostB);
  return a === b || a.startsWith(b) || b.startsWith(a);
}

const MAX_HOPS = 10;

/** Sayfa içi yönlendirme: <meta refresh> ya da location.href/replace/assign. Bulunamazsa null. */
export function extractClientRedirect(html, baseUrl) {
  let raw = null;
  const metaTag = html.match(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/i)?.[0];
  if (metaTag) raw = metaTag.match(/url\s*=\s*['"]?([^'"\s>;]+)/i)?.[1] ?? null;
  if (!raw) raw = html.match(/(?:window\.|top\.|document\.|self\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i)?.[1] ?? null;
  if (!raw) raw = html.match(/location\.(?:replace|assign)\(\s*["']([^"']+)["']\s*\)/i)?.[1] ?? null;
  if (!raw) return null;
  try {
    return new URL(raw, baseUrl).href;
  } catch {
    return null;
  }
}

/**
 * Adrese gidip yönlendirmeleri adım adım izler (HTTP 3xx + sayfa içi yönlendirme).
 * Son adresi, durum kodunu ve zinciri döndürür. Ulaşılamazsa { error }.
 */
export async function resolveRedirect(origin) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      let current = origin + '/';
      const chain = [];
      const cookies = new Map();
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const headers = { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'tr,en;q=0.8' };
        if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(25_000), headers });
        for (const c of res.headers.getSetCookie?.() ?? []) {
          const [pair] = c.split(';');
          const i = pair.indexOf('=');
          if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
        }
        const status = res.status;
        const location = res.headers.get('location');
        if (status >= 300 && status < 400 && location) {
          const next = new URL(location, current).href;
          chain.push(`HTTP ${status}: ${current} -> ${next}`);
          try { await res.body?.cancel(); } catch { /* yoksay */ }
          current = next;
          continue;
        }
        // HTTP yönlendirmesi yok: sayfa içi yönlendirme var mı bak (yalnızca başka ama aynı markalı alan adına)
        if (status < 400) {
          const html = (await res.text()).slice(0, 200_000);
          const next = extractClientRedirect(html, current);
          if (next) {
            const a = new URL(current).host.toLowerCase();
            const b = new URL(next).host.toLowerCase();
            if (a !== b && sameBrand(a, b)) {
              chain.push(`SAYFA İÇİ ${status}: ${current} -> ${next}`);
              current = next;
              continue;
            }
          }
        } else {
          try { await res.body?.cancel(); } catch { /* yoksay */ }
        }
        return { finalUrl: current, status, chain };
      }
      return { error: 'çok fazla yönlendirme', chain };
    } catch (e) {
      if (attempt === 2) return { error: String(e?.cause?.code || e?.message || e) };
    }
  }
  return { error: 'bilinmeyen hata' };
}

// Cloudflare, ülke engeli vb. korumalar çalıştırıcı IP'sine 401/403/406/429/451/503 verebilir;
// yönlendirme yine de görülmüş olur. 404 ve diğer 5xx (site bozuk) kabul edilmez.
const OK_STATUS = (s) => s < 400 || [401, 403, 406, 429, 451, 503].includes(s);

/**
 * Her origin için yönlendirmeyi çözer ve eski -> yeni eşlemesini üretir.
 * resolver: (origin) => { finalUrl, status, chain } | { error }
 */
export async function planChanges(origins, resolver, { allowBrandChange = false } = {}) {
  const mapping = new Map(); // küçük harfli eski origin -> yeni origin
  const notes = [];
  for (const origin of origins) {
    const r = await resolver(origin);
    const chain = r.chain || [];
    const add = (level, text) => notes.push({ level, text, chain });
    if (r.error) {
      add('warning', `${origin}: ulaşılamadı (${r.error}); değiştirilmedi`);
      continue;
    }
    let finalUrl;
    try {
      finalUrl = new URL(r.finalUrl);
    } catch {
      add('warning', `${origin}: son adres okunamadı; değiştirilmedi`);
      continue;
    }
    const oldHost = new URL(origin).host.toLowerCase();
    const newHost = finalUrl.host.toLowerCase();
    if (newHost === oldHost) {
      add('info', `${origin}: yönlendirme yok (yanıt kodu ${r.status})`);
      continue;
    }
    if (finalUrl.protocol !== 'https:') {
      add('warning', `${origin} -> ${finalUrl.origin}: https değil; atlandı`);
      continue;
    }
    if (!OK_STATUS(r.status)) {
      add('warning', `${origin} -> ${finalUrl.origin}: yanıt kodu ${r.status}; atlandı`);
      continue;
    }
    if (!allowBrandChange && !sameBrand(oldHost, newHost)) {
      add(
        'warning',
        `${origin} -> ${finalUrl.origin}: site adı değişmiş görünüyor, güvenlik için atlandı (allow_brand_change ile izin verilebilir)`
      );
      continue;
    }
    mapping.set(origin.toLowerCase(), finalUrl.origin);
    add('change', `${origin} -> ${finalUrl.origin} (yanıt kodu ${r.status})`);
  }
  return { mapping, notes };
}

/** Metindeki url/searchUrl/episodeUrl/resultUrlTemplate değerlerinin başındaki origin'i eşlemeye göre değiştirir. */
export function applyMapping(text, mapping) {
  const keys = URL_KEYS.join('|');
  const re = new RegExp(`("(?:${keys})"\\s*:\\s*")(https:\\/\\/[^/"?#]+)(?=[/"?#])`, 'gi');
  return text.replace(re, (whole, prefix, origin) => {
    const next = mapping.get(origin.toLowerCase());
    return next ? prefix + next : whole;
  });
}

/** İlk (en üstteki) "version" sayısını 1 artırır. */
export function bumpVersion(text) {
  const re = /("version"\s*:\s*)(\d+)/;
  const m = text.match(re);
  if (!m) throw new Error('plugins.json içinde "version" bulunamadı');
  const oldVersion = Number(m[2]);
  const newVersion = oldVersion + 1;
  return { text: text.replace(re, (_, p) => p + newVersion), oldVersion, newVersion };
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}

async function main() {
  const file = process.env.PLUGINS_FILE || 'plugins.json';
  const allowBrandChange = String(process.env.ALLOW_BRAND_CHANGE || 'false').toLowerCase() === 'true';

  const original = readFileSync(file, 'utf8');
  const data = JSON.parse(original); // bozuksa burada hata verir ve iş durur
  const origins = [...collectOrigins(data)].sort();
  console.log(`Kontrol edilecek alan adı sayısı: ${origins.length}`);

  const { mapping, notes } = await planChanges(origins, resolveRedirect, { allowBrandChange });

  const md = ['## Alan adı kontrolü', ''];
  for (const n of notes) {
    if (n.level === 'warning') console.log(`::warning::${n.text}`);
    else console.log(n.text);
    md.push(`- ${n.level === 'change' ? '🔁' : n.level === 'warning' ? '⚠️' : '✅'} ${n.text}`);
    for (const c of n.chain) {
      console.log(`    ${c}`);
      md.push(`  - \`${c}\``);
    }
  }

  if (mapping.size === 0) {
    console.log('Değişiklik yok.');
    md.push('', '**Değişiklik yok.**');
    summary(md);
    setOutput('changed', 'false');
    return;
  }

  let text = applyMapping(original, mapping);
  const bumped = bumpVersion(text);
  text = bumped.text;

  // Doğrulama: JSON geçerli, sürüm tam 1 arttı, eski alan adları adres alanlarında kalmadı
  const check = JSON.parse(text);
  if (check.version !== data.version + 1 || check.version !== bumped.newVersion) {
    throw new Error('Sürüm doğrulaması başarısız; dosya yazılmadı');
  }
  const remaining = collectOrigins(check);
  for (const old of mapping.keys()) {
    for (const r of remaining) {
      if (r.toLowerCase() === old) throw new Error(`Eski adres hâlâ duruyor: ${old}; dosya yazılmadı`);
    }
  }

  writeFileSync(file, text, 'utf8');

  const lines = [...mapping].map(([from, to]) => `- ${from} -> ${to}`);
  const message = [
    `chore(plugins): alan adı güncellendi (v${bumped.oldVersion} -> v${bumped.newVersion})`,
    '',
    ...lines,
  ].join('\n');
  const msgFile = `${process.env.RUNNER_TEMP || '/tmp'}/commit-msg.txt`;
  writeFileSync(msgFile, message + '\n', 'utf8');

  md.push('', `**Sürüm ${bumped.oldVersion} -> ${bumped.newVersion} yapıldı.**`);
  summary(md);
  setOutput('changed', 'true');
  setOutput('msg_file', msgFile);
  console.log(`Güncellendi: v${bumped.oldVersion} -> v${bumped.newVersion}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exit(1);
  });
}
