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

/** Adrese gidip yönlendirmeleri izler; son adresi ve durum kodunu döndürür. Ulaşılamazsa null. */
export async function resolveRedirect(origin) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(origin + '/', {
        redirect: 'follow',
        signal: AbortSignal.timeout(25_000),
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'tr,en;q=0.8' },
      });
      const finalUrl = res.url || origin + '/';
      try {
        await res.body?.cancel();
      } catch {
        /* yoksay */
      }
      return { finalUrl, status: res.status };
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
 * resolver: (origin) => { finalUrl, status } | { error }
 */
export async function planChanges(origins, resolver, { allowBrandChange = false } = {}) {
  const mapping = new Map(); // küçük harfli eski origin -> yeni origin
  const notes = [];
  for (const origin of origins) {
    const r = await resolver(origin);
    if (r.error) {
      notes.push({ level: 'warning', text: `${origin}: ulaşılamadı (${r.error}); değiştirilmedi` });
      continue;
    }
    let finalUrl;
    try {
      finalUrl = new URL(r.finalUrl);
    } catch {
      notes.push({ level: 'warning', text: `${origin}: son adres okunamadı; değiştirilmedi` });
      continue;
    }
    const oldHost = new URL(origin).host.toLowerCase();
    const newHost = finalUrl.host.toLowerCase();
    if (newHost === oldHost) {
      notes.push({ level: 'info', text: `${origin}: yönlendirme yok / aynı alan adı` });
      continue;
    }
    if (finalUrl.protocol !== 'https:') {
      notes.push({ level: 'warning', text: `${origin} -> ${finalUrl.origin}: https değil; atlandı` });
      continue;
    }
    if (!OK_STATUS(r.status)) {
      notes.push({ level: 'warning', text: `${origin} -> ${finalUrl.origin}: yanıt kodu ${r.status}; atlandı` });
      continue;
    }
    if (!allowBrandChange && !sameBrand(oldHost, newHost)) {
      notes.push({
        level: 'warning',
        text: `${origin} -> ${finalUrl.origin}: site adı değişmiş görünüyor, güvenlik için atlandı (allow_brand_change ile izin verilebilir)`,
      });
      continue;
    }
    mapping.set(origin.toLowerCase(), finalUrl.origin);
    notes.push({ level: 'change', text: `${origin} -> ${finalUrl.origin}` });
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
