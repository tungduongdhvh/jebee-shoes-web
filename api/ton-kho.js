// /api/ton-kho — Danh sach san pham giay + ton kho tu Pancake POS.
// AN TOAN: chi tra field cong khai (ma, ten, anh, mau, size, sku, gia ban, ton, id bien the).
// KHONG bao gio tra gia nhap / gia von.
//
// TOC DO: khach LUON doc tu cache Redis (~0.2s). Goi POS nang (8-30s) chi chay NGAM
// (nhanh ?__refresh=1, gated bang lock) -> khach khong bao gio phai cho.
//   tk:v    = {ts, p}  payload da build (KHONG het han -> luon co de phuc vu)
//   tk:sold = {ts, m}  soldMap analytics (cache 30 phut, cu re-fetch)
//   tk:lock = khoa 90s de chi 1 request kich refresh nen / chi refresh khi co lock
export default async function handler(req, res) {
  const key = process.env.POS_API_KEY;
  const shop = process.env.POS_SHOP_ID;
  if (!key || !shop) return res.status(500).json({ error: "Thieu POS_API_KEY hoac POS_SHOP_ID" });
  const base = "https://pos.pancake.vn/api/v1/shops/" + shop;
  const q = req.query || {};
  const KURL = process.env.KV_REST_API_URL, KTOK = process.env.KV_REST_API_TOKEN;
  const REFRESH_SEC = 120;        // coi payload la "cu" sau 2 phut -> kich refresh ngam
  const SOLD_TTL = 30 * 60 * 1000; // soldMap cache 30 phut

  // ---- Upstash REST pipeline (khong can SDK) ----
  const kv = async function (cmds) {
    if (!KURL || !KTOK) return null;
    try {
      const r = await fetch(KURL + "/pipeline", { method: "POST", headers: { Authorization: "Bearer " + KTOK, "Content-Type": "application/json" }, body: JSON.stringify(cmds) });
      if (!r.ok) return null;
      return await r.json(); // [{result:...}, ...]
    } catch (e) { return null; }
  };
  const kvResult = function (arr, i) { return arr && arr[i] && typeof arr[i].result !== "undefined" ? arr[i].result : null; };

  const imgUrl = function (im) {
    if (!im) return null;
    if (typeof im === "string") return im;
    return im.url || im.image_url || im.src || null;
  };
  const cleanName = function (name) {
    let n = " " + (name || "") + " ";
    n = n.replace(/\[[^\]]*\]/g, " ");            // bo [HANG MOI], [Tang ...]
    n = n.replace(/\bJB[0-9][0-9A-Za-z\-]*/g, " "); // bo ma JB5359...
    n = n.replace(/ch[íi]nh h[ãa]ng/gi, " ");
    n = n.replace(/[\-–|]\s*$/g, " ");
    n = n.replace(/\s{2,}/g, " ").trim();
    n = n.replace(/^[\-–|,\s]+/, "").replace(/[\-–|,\s]+$/, "").trim();
    return n || (name || "").trim();
  };

  // ---- Lay 1 trang san pham POS ----
  const fetchPage = async function (page) {
    const url = base + "/products?api_key=" + encodeURIComponent(key) + "&page=" + page + "&page_size=100";
    const r = await fetch(url);
    if (!r.ok) { const e = new Error("POS tra ve " + r.status); e.status = r.status; throw e; }
    const j = await r.json();
    const list = (j && (j.data || j.products || j.entries)) || [];
    const totalPages = (j && (j.total_pages || (j.paging && j.paging.total_pages))) || null;
    return { list: list, totalPages: totalPages };
  };

  // ---- Lay TAT CA san pham (trang 1 tuan tu -> cac trang con lai SONG SONG) ----
  const fetchAll = async function () {
    const first = await fetchPage(1);
    let all = first.list.slice();
    if (first.totalPages && first.totalPages > 1) {
      const ps = [];
      for (let p = 2; p <= Math.min(first.totalPages, 30); p++) ps.push(fetchPage(p));
      const rest = await Promise.all(ps);
      rest.forEach(function (r) { all = all.concat(r.list); });
    } else if (first.list.length === 100) {
      // POS khong tra total_pages -> doc tuan tu toi khi trang ngan
      let p = 2, guard = 0;
      while (guard++ < 29) {
        const r = await fetchPage(p);
        all = all.concat(r.list);
        if (r.list.length < 100) break;
        p++;
      }
    }
    return all;
  };

  // ---- soldMap (analytics/sale) — cache Redis 30 phut (cau nang nhat) ----
  const getSoldMap = async function () {
    const c = await kv([["GET", "tk:sold"]]);
    const cached = kvResult(c, 0);
    if (cached) { try { const o = JSON.parse(cached); if (o && (Date.now() - (o.ts || 0)) < SOLD_TTL) return o.m; } catch (e) {} }
    let soldMap = null;
    try {
      const since = "2024-01-01T00:00:00Z";
      const until = new Date().toISOString();
      const sUrl = base + "/analytics/sale?api_key=" + encodeURIComponent(key)
        + "&since=" + encodeURIComponent(since) + "&until=" + encodeURIComponent(until)
        + "&split_by[]=" + encodeURIComponent("Variation.product_id");
      const sr = await fetch(sUrl);
      if (sr.ok) {
        const sj = await sr.json();
        soldMap = {};
        ((sj && sj.data) || []).forEach(function (d) {
          const cid = d.product && d.product.custom_id;
          const sold = d.success && typeof d.success.product_count === "number" ? d.success.product_count : 0;
          if (cid) soldMap[String(cid).toUpperCase()] = sold;
        });
      }
    } catch (e) { soldMap = null; }
    if (soldMap) { await kv([["SET", "tk:sold", JSON.stringify({ ts: Date.now(), m: soldMap })]]); return soldMap; }
    // analytics loi -> dung ban cache cu (bat ky tuoi nao) neu co
    if (cached) { try { const o = JSON.parse(cached); if (o && o.m) return o.m; } catch (e) {} }
    return null;
  };

  // ---- Build payload cong khai tu danh sach POS ----
  const buildPayload = async function () {
    const all = await fetchAll();

    const inShoeCat = function (p) {
      const cats = (p.categories || []).map(function (c) { return (c.name || "").toLowerCase(); }).join(" ");
      return /gi[aà]y|dep|dép/.test(cats);
    };

    const out = [];
    all.forEach(function (p) {
      if (!inShoeCat(p)) return;
      const ten = cleanName(p.name);
      const low = ten.toLowerCase();
      if (/t[aấ]t|v[oớ]|^l[oó]t\b|thanh l[íy]/.test(low)) return; // bo tat/vo/lot/thanh ly

      const vimgs = [];
      let giaMin = null, giaGoc = null;
      const vars = (p.variations || []).filter(function (v) { return !v.is_removed && !v.is_hidden; }).map(function (v) {
        const f = v.fields || [];
        const get = function (n) { const x = f.find(function (a) { return (a.name || "").toLowerCase().indexOf(n) >= 0; }); return x ? x.value : null; };
        const va = (v.images || []).map(imgUrl).filter(Boolean);
        va.forEach(function (u) { if (vimgs.indexOf(u) < 0) vimgs.push(u); });
        const gia = v.retail_price_after_discount || v.retail_price || 0;
        const goc = v.retail_price || 0;
        if (gia > 0 && (giaMin === null || gia < giaMin)) giaMin = gia;
        if (goc > giaGoc) giaGoc = goc;
        return {
          id: v.id,
          sku: v.barcode || String(v.display_id || ""),
          mau: get("màu") || get("mau") || get("color") || null,
          size: get("size") || v.size || null,
          gia: gia,
          ton: v.remain_quantity || 0,
          anh: va[0] || null
        };
      });
      if (giaMin === null) return; // khong co bien the ban duoc

      const pimg = imgUrl(p.image);
      const images = [];
      if (pimg) images.push(pimg);
      vimgs.forEach(function (u) { if (images.indexOf(u) < 0) images.push(u); });

      out.push({
        ma: p.custom_id || String(p.display_id),
        ten: ten,
        ten_goc: p.name,
        anh: pimg || vimgs[0] || null,
        images: images,
        gia: giaMin,
        gia_goc: giaGoc > giaMin ? giaGoc : null,
        variations: vars
      });
    });

    // Sap xep best-seller: 5 mau moi luon len dau, con lai theo SO DA BAN giam dan.
    const NEW5 = ["JB708", "JB619", "JB622", "JB367", "JB5502"];
    const soldMap = await getSoldMap();
    out.forEach(function (p) { p.da_ban = (soldMap && soldMap[(p.ma || "").toUpperCase()]) || 0; });
    out.sort(function (a, b) {
      const na = NEW5.indexOf((a.ma || "").toUpperCase());
      const nb = NEW5.indexOf((b.ma || "").toUpperCase());
      if (na >= 0 && nb >= 0) return na - nb;  // giu thu tu NEW5
      if (na >= 0) return -1;
      if (nb >= 0) return 1;
      return b.da_ban - a.da_ban;               // ban nhieu len truoc
    });
    return { tong: out.length, san_pham: out };
  };

  // ======================================================================
  // NHANH REFRESH NGAM: /api/ton-kho?__refresh=1
  // Chi chay khi co tk:lock (do nhanh chinh dat) -> chong goi POS tu ben ngoai.
  // ======================================================================
  if (q.__refresh) {
    res.setHeader("Cache-Control", "no-store");
    const lk = await kv([["GET", "tk:lock"]]);
    if (!kvResult(lk, 0)) return res.status(204).end(); // khong co lock -> bo qua
    try {
      const payload = await buildPayload();
      await kv([["SET", "tk:v", JSON.stringify({ ts: Date.now(), p: payload })], ["DEL", "tk:lock"]]);
      return res.status(200).json({ refreshed: true, tong: payload.tong });
    } catch (e) {
      await kv([["DEL", "tk:lock"]]);
      return res.status(500).json({ error: String((e && e.message) || e) });
    }
  }

  try {
    // ====== Nhanh dac biet (combo/debug/fields/diag): doc LIVE (can raw 'all') ======
    if (q.combo || q.debug || q.fields || q.diag) {
      const all = await fetchAll();

      // Tra 1 san pham theo ma (custom_id) — DUNG cho combo tat.
      if (q.combo) {
        const want = String(q.combo).toUpperCase().replace(/[^A-Z0-9]/g, "");
        const norm = function (s) { return (s || "").toString().toUpperCase().replace(/[^A-Z0-9]/g, ""); };
        const p = all.find(function (x) {
          return norm(x.custom_id) === want || norm(x.display_id) === want || norm(x.name).indexOf(want) >= 0;
        });
        if (!p) return res.status(404).json({ error: "Khong tim thay " + q.combo });
        const v = (p.variations || []).filter(function (vv) { return !vv.is_removed && !vv.is_hidden; })[0] || (p.variations || [])[0] || {};
        const gpos = v.retail_price_after_discount || v.retail_price || 0;
        const va = (v.images || []).map(imgUrl).filter(Boolean);
        res.setHeader("Cache-Control", "s-maxage=120, stale-while-revalidate=604800");
        return res.status(200).json({ san_pham: {
          ma: p.custom_id || String(p.display_id),
          ten: cleanName(p.name) || p.name,
          anh: imgUrl(p.image) || va[0] || null,
          vid: v.id || null,
          sku: v.barcode || String(v.display_id || ""),
          gia_pos: gpos,
          ton: v.remain_quantity || 0
        } });
      }

      if (q.debug) {
        const cats = {};
        all.forEach(function (p) { (p.categories || []).forEach(function (c) { const k = c.name || c.id; cats[k] = (cats[k] || 0) + 1; }); });
        return res.status(200).json({ tong: all.length, danh_muc: cats });
      }

      if (q.fields) {
        const p0 = all.find(function (p) { const cats = (p.categories || []).map(function (c) { return (c.name || "").toLowerCase(); }).join(" "); return /gi[aà]y|dep|dép/.test(cats); }) || all[0] || {};
        const v0 = (p0.variations || [])[0] || {};
        const bad = /price|import|von|cost|gia|capital|profit|loi_nhuan|nhap/i;
        const good = /sold|sell|ban|order|purchas|quantit|remain|total|count/i;
        const pick = function (o) { const r = {}; Object.keys(o || {}).forEach(function (k) { if (good.test(k) && !bad.test(k) && (typeof o[k] === "number" || typeof o[k] === "string")) r[k] = o[k]; }); return r; };
        return res.status(200).json({
          product_keys: Object.keys(p0),
          variation_keys: Object.keys(v0),
          product_sold_like: pick(p0),
          variation_sold_like: pick(v0)
        });
      }

      // diag
      const qd = String(q.diag);
      const shoeRe = /gi[aà]y|dep|dép/;
      const nameBlockRe = /t[aấ]t|v[oớ]|^l[oó]t\b|thanh l[íy]/;
      const rows = all.map(function (p) {
        const cats = (p.categories || []).map(function (c) { return (c.name || "").toLowerCase(); }).join(" ");
        const ten = cleanName(p.name);
        const vars = (p.variations || []).filter(function (v) { return !v.is_removed && !v.is_hidden; });
        let giaMin = null;
        vars.forEach(function (v) { const g = v.retail_price_after_discount || v.retail_price || 0; if (g > 0 && (giaMin === null || g < giaMin)) giaMin = g; });
        const inShoe = shoeRe.test(cats);
        const nameBlocked = nameBlockRe.test(ten.toLowerCase());
        const shown = inShoe && !nameBlocked && giaMin !== null;
        let ly_do = "HIEN";
        if (!shown) {
          if (!inShoe) ly_do = "KHONG thuoc danh muc giay/dep (cat=" + cats + ")";
          else if (nameBlocked) ly_do = "Ten bi chan (tat/vo/lot/thanh ly)";
          else if (giaMin === null) ly_do = "KHONG co bien the ban duoc (0 bien the co gia>0, " + (p.variations || []).length + " bien the tong)";
        }
        return {
          ma: p.custom_id || null,
          display_id: p.display_id,
          ten_goc: p.name,
          so_bien_the: (p.variations || []).length,
          bien_the_ban_duoc: giaMin !== null,
          trong_danh_muc_giay: inShoe,
          hien_tren_web: shown,
          ly_do: ly_do
        };
      });
      let filtered = rows;
      if (qd !== "1" && qd !== "all") {
        const codes = qd.toUpperCase().split(/[,\s]+/).filter(Boolean);
        filtered = rows.filter(function (r) {
          const hay = ((r.ma || "") + " " + (r.ten_goc || "")).toUpperCase();
          return codes.some(function (c) { return hay.indexOf(c) >= 0; });
        });
      }
      return res.status(200).json({ tong_tho: all.length, tim_thay: filtered.length, san_pham: filtered });
    }

    // ====== NHANH CHINH: phuc vu tu cache Redis (nhanh) + refresh ngam ======
    const got = await kv([["GET", "tk:v"]]);
    const raw = kvResult(got, 0);
    if (raw) {
      let obj = null; try { obj = JSON.parse(raw); } catch (e) {}
      if (obj && obj.p) {
        const age = (Date.now() - (obj.ts || 0)) / 1000;
        if (age > REFRESH_SEC) {
          // lay lock (chi 1 request kich refresh) roi goi nhanh refresh ngam (khong cho xong)
          const lock = await kv([["SET", "tk:lock", "1", "NX", "EX", "90"]]);
          if (kvResult(lock, 0) === "OK") {
            const host = req.headers["x-forwarded-host"] || req.headers.host;
            const proto = req.headers["x-forwarded-proto"] || "https";
            if (host) {
              const url = proto + "://" + host + "/api/ton-kho?__refresh=1";
              try { await Promise.race([ fetch(url).catch(function () {}), new Promise(function (r) { setTimeout(r, 600); }) ]); } catch (e) {}
            }
          }
        }
        res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=604800");
        return res.status(200).json(obj.p);
      }
    }

    // ====== COLD: Redis rong -> build truc tiep (cham 1 lan) + nap Redis ======
    const payload = await buildPayload();
    await kv([["SET", "tk:v", JSON.stringify({ ts: Date.now(), p: payload })]]);
    res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=604800");
    return res.status(200).json(payload);
  } catch (e) {
    const st = (e && e.status) || 500;
    return res.status(st).json({ error: String((e && e.message) || e) });
  }
}
